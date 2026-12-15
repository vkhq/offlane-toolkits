// SPDX-License-Identifier: MIT
// office-convert: turns Office files into PDFs and PDFs into Office files,
// with the converter and Java runtime beside it, and nothing else.
//
//   office-convert to-pdf <document> <out.pdf>
//   office-convert from-pdf <in.pdf> <out.docx|.pptx|.xlsx|.odt|.odp|.ods|.rtf|.txt>
//   office-convert to-pdfa <1a|1b|2a|2b|2u|3a|3b|3u|4> <in.pdf> <out.pdf>
//                                         an archival PDF/A copy (an a level
//                                         needs a tagged PDF; without one the
//                                         b level is made, and said so)
//   office-convert --version
//   office-convert sandbox-profile        the confinement Java runs in
//   office-convert check-network <port>   confines itself as for a
//                                         conversion, then tries the network:
//                                         127.0.0.1:<port>, and a name lookup
//
// Every Java flag is fixed here; the environment is not passed on, so no
// JAVA_TOOL_OPTIONS or the like reaches Java either. Before Java starts the
// process is confined by macOS's sandbox: no network at all, no program but
// this runtime's java, and no new processes. Java's temporary files go into
// a folder made beside the output, removed when it ends.
//
// Exit status: 0 converted; 1 the file couldn't be converted (damaged,
// empty, not a kind it reads); 2 a mistake in the arguments, or the output
// exists already; 3 it took too long and was stopped; 4 it couldn't start
// (the runtime is missing, or it couldn't be confined); 5 it was stopped.
#define _DARWIN_C_SOURCE
#define _DEFAULT_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <fts.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <netdb.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <mach-o/dyld.h>
extern int sandbox_init(const char *profile, uint64_t flags, char **error);
extern void sandbox_free_error(char *error);
#endif

#define VERSION "office-convert 1 (Stirling Office Convert 0.5.0, Java 25.0.5.1)"

enum { kDone, kFailed, kUsage, kTooLong, kCantStart, kStopped };

// The converter stops itself after this long; past it and a little more,
// the launcher stops Java.
#define CONVERT_SECONDS 300
#define KILL_SECONDS (CONVERT_SECONDS + 30)

static char root[PATH_MAX];  // the toolkit's folder: bin/.. resolved
static char java[PATH_MAX];
static char profile[PATH_MAX * 2 + 512];
static volatile sig_atomic_t stopped = 0;
static volatile sig_atomic_t too_long = 0;
static volatile pid_t child = 0;

/** Writes "<a><b>" into `to`; false when it doesn't fit. */
static int join(char *to, size_t size, const char *a, const char *b) {
  size_t n = strlen(a), m = strlen(b);
  if (n + m + 1 > size) return 0;
  memcpy(to, a, n);
  memcpy(to + n, b, m + 1);
  return 1;
}

static int fail(int code, const char *what, const char *detail) {
  fprintf(stderr, "office-convert: %s%s%s\n", what, detail ? ": " : "", detail ? detail : "");
  return code;
}

static int ends_with(const char *s, const char *end) {
  size_t a = strlen(s), b = strlen(end);
  return a >= b && strcasecmp(s + a - b, end) == 0;
}

/** Finds the toolkit's folder from where this program is. */
static int locate(void) {
  char self[PATH_MAX];
#if defined(__APPLE__)
  uint32_t size = sizeof self;
  if (_NSGetExecutablePath(self, &size) != 0) return -1;
#else
  ssize_t n = readlink("/proc/self/exe", self, sizeof self - 1);
  if (n < 0) return -1;
  self[n] = 0;
#endif
  char real[PATH_MAX];
  if (!realpath(self, real)) return -1;
  char *slash = strrchr(real, '/');  // .../bin/office-convert
  if (!slash) return -1;
  *slash = 0;
  slash = strrchr(real, '/');  // .../bin
  if (!slash) return -1;
  *slash = 0;
  if (!join(root, sizeof root, real, "") || !join(java, sizeof java, root, "/runtime/bin/java")) return -1;
  return 0;
}

/** The sandbox profile, with java's path quoted for it. */
static void make_profile(void) {
  char quoted[PATH_MAX * 2];
  size_t j = 0;
  for (const char *p = java; *p && j < sizeof quoted - 2; p++) {
    if (*p == '"' || *p == '\\') quoted[j++] = '\\';
    quoted[j++] = *p;
  }
  quoted[j] = 0;
  snprintf(profile, sizeof profile,
           "(version 1)(allow default)(deny network*)"
           // Names are looked up by a system service, over Mach messages,
           // not sockets: that is refused too, so no lookup leaves the Mac.
           "(deny mach-lookup (global-name \"com.apple.mDNSResponder\")"
           " (global-name \"com.apple.mDNSResponderHelper\")"
           " (global-name \"com.apple.dnssd.service\"))"
           "(deny process-exec*)(allow process-exec (literal \"%s\"))"
           "(deny process-fork)",
           quoted);
}

/** Confines this process, and what it runs, as the profile says. */
static int confine(const char *with) {
#if defined(__APPLE__)
  char *error = NULL;
  if (sandbox_init(with, 0, &error) != 0) {
    if (error) {
      fprintf(stderr, "office-convert: %s\n", error);
      sandbox_free_error(error);
    }
    return -1;
  }
  return 0;
#else
  (void)with;
  return -1;  // never runs unconfined
#endif
}

/** Removes a folder and everything in it. */
static void remove_tree(const char *dir) {
  char *paths[] = {(char *)dir, NULL};
  FTS *fts = fts_open(paths, FTS_PHYSICAL | FTS_NOCHDIR | FTS_XDEV, NULL);
  if (!fts) return;
  FTSENT *e;
  while ((e = fts_read(fts))) {
    if (e->fts_info == FTS_DP) rmdir(e->fts_accpath);
    else if (e->fts_info != FTS_D) unlink(e->fts_accpath);
  }
  fts_close(fts);
}

static void on_stop(int sig) {
  (void)sig;
  stopped = 1;
  if (child > 0) kill(child, SIGTERM);
}

static void on_alarm(int sig) {
  (void)sig;
  too_long = 1;
  if (child > 0) kill(child, SIGKILL);
}

/** Whether a file starts with a PDF header (in its first 1024 bytes, as
 *  readers allow). -1 when it can't be read. */
static int is_pdf(const char *file) {
  int fd = open(file, O_RDONLY);
  if (fd < 0) return -1;
  char head[1025];
  ssize_t n = read(fd, head, 1024);
  close(fd);
  if (n < 0) return -1;
  for (ssize_t i = 0; i + 5 <= n; i++) {
    if (memcmp(head + i, "%PDF-", 5) == 0) return 1;
  }
  return 0;
}

/** Tries the network as a conversion would find it: confined first. */
static int check_network(const char *port_text) {
  char *end;
  long port = strtol(port_text, &end, 10);
  if (*end || port < 1 || port > 65535) return fail(kUsage, "not a port", port_text);
  if (confine(profile) != 0) return fail(kCantStart, "couldn't confine this process", NULL);
  int s = socket(AF_INET, SOCK_STREAM, 0);
  if (s < 0) {
    printf("refused: socket: %s\n", strerror(errno));
    return kDone;
  }
  struct sockaddr_in to = {0};
  to.sin_family = AF_INET;
  to.sin_port = htons((uint16_t)port);
  to.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(s, (struct sockaddr *)&to, sizeof to) != 0) {
    printf("refused: connect to 127.0.0.1:%ld: %s\n", port, strerror(errno));
    close(s);
    return errno == EPERM || errno == EACCES ? kDone : kFailed;
  }
  close(s);
  printf("NOT refused: connected to 127.0.0.1:%ld\n", port);
  return kFailed;
}

/** Tries a name lookup, after the connection was refused. */
static int check_lookup(void) {
  struct addrinfo *found = NULL;
  int error = getaddrinfo("example.com", "443", NULL, &found);
  if (error == 0) {
    freeaddrinfo(found);
    printf("NOT refused: looked up example.com\n");
    return kFailed;
  }
  printf("refused: look up example.com: %s\n", gai_strerror(error));
  return kDone;
}

enum { kToPdf, kFromPdf, kToPdfa };

static int convert(int mode, const char *level, const char *in, const char *out) {
  struct stat st;
  if (stat(in, &st) != 0) return fail(kFailed, "can't read", in);
  if (!S_ISREG(st.st_mode)) return fail(kFailed, "not a file", in);
  if (st.st_size == 0) return fail(kFailed, "the file is empty", in);
  if (lstat(out, &st) == 0) return fail(kUsage, "the output exists already", out);
  int pdf = is_pdf(in);
  if (pdf < 0) return fail(kFailed, "can't read", in);
  if (mode == kToPdf || mode == kToPdfa) {
    if (!ends_with(out, ".pdf")) return fail(kUsage, "the output must end in .pdf", out);
    if (mode == kToPdf && pdf) return fail(kFailed, "this is a PDF already", in);
    if (mode == kToPdfa && !pdf) return fail(kFailed, "not a PDF", in);
  } else {
    static const char *kinds[] = {".docx", ".pptx", ".xlsx", ".odt", ".odp", ".ods", ".rtf", ".txt"};
    int known = 0;
    for (size_t i = 0; i < sizeof kinds / sizeof *kinds; i++) known |= ends_with(out, kinds[i]);
    if (!known) return fail(kUsage, "the output must end in .docx, .pptx, .xlsx, .odt, .odp, .ods, .rtf or .txt", out);
    if (!pdf) return fail(kFailed, "not a PDF", in);
  }
  if (access(java, X_OK) != 0) return fail(kCantStart, "the Java runtime is missing", java);

  // The job's folder: the output's. Java's temporary files go in a folder
  // of their own there.
  char job[PATH_MAX];
  if (!join(job, sizeof job, out, "")) return fail(kUsage, "the path is too long", out);
  char *slash = strrchr(job, '/');
  if (slash == job) job[1] = 0;
  else if (slash) *slash = 0;
  else snprintf(job, sizeof job, ".");
  char tmp[PATH_MAX];
  if (!join(tmp, sizeof tmp, job, "/.office-convert-XXXXXX")) return fail(kUsage, "the path is too long", out);
  if (!mkdtemp(tmp)) return fail(kFailed, "can't make a temporary folder beside the output", strerror(errno));
  char tmpReal[PATH_MAX];
  if (!realpath(tmp, tmpReal)) join(tmpReal, sizeof tmpReal, tmp, "");

  char jar[PATH_MAX], fonts[PATH_MAX], tmpdir[PATH_MAX + 32], home[PATH_MAX + 32];
  if (!join(jar, sizeof jar, root, "/lib/office-convert.jar") || !join(fonts, sizeof fonts, root, "/fonts") ||
      !join(tmpdir, sizeof tmpdir, "-Djava.io.tmpdir=", tmpReal) || !join(home, sizeof home, "-Duser.home=", tmpReal)) {
    remove_tree(tmp);
    return fail(kUsage, "the path is too long", out);
  }
  char timeout[16];
  snprintf(timeout, sizeof timeout, "%d", CONVERT_SECONDS);
  // to-pdfa: the converter's --pdfa and the level, checked against the
  // list in main(); otherwise nothing.
  char *pdfa = mode == kToPdfa ? "--pdfa" : NULL;
  char *args[] = {
      java,
      "-Xmx1g",
      "-XX:+UseSerialGC",
      "-XX:-UsePerfData",
      "-XX:ErrorFile=/dev/null",
      "-Djava.awt.headless=true",
      "-Dfile.encoding=UTF-8",
      "-Djava.net.useSystemProxies=false",
      tmpdir,
      home,
      "-jar", jar,
      (char *)in, "-o", (char *)out,
      "--timeout", timeout,
      "--fonts", fonts,
      "--no-system-fonts",
      "--font-map", "Calibri=Carlito",
      "--font-map", "Cambria=Caladea",
      pdfa, (char *)level,
      NULL,
  };
  char *env[] = {"LANG=en_US.UTF-8", "LC_ALL=en_US.UTF-8", NULL};

  struct sigaction stop = {0};
  stop.sa_handler = on_stop;
  sigaction(SIGTERM, &stop, NULL);
  sigaction(SIGINT, &stop, NULL);
  struct sigaction late = {0};
  late.sa_handler = on_alarm;
  sigaction(SIGALRM, &late, NULL);

  pid_t pid = fork();
  if (pid < 0) {
    remove_tree(tmp);
    return fail(kCantStart, "can't start Java", strerror(errno));
  }
  if (pid == 0) {
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    if (confine(profile) != 0) {
      fprintf(stderr, "office-convert: couldn't confine Java\n");
      _exit(100 + kCantStart);
    }
    execve(java, args, env);
    fprintf(stderr, "office-convert: can't start Java: %s\n", strerror(errno));
    _exit(100 + kCantStart);
  }
  child = pid;
  // The launcher itself needs no network or programs either from now on.
  confine("(version 1)(allow default)(deny network*)(deny process-exec*)(deny process-fork)");
  alarm(KILL_SECONDS);
  struct timeval began, ended;
  gettimeofday(&began, NULL);
  int status = 0;
  struct rusage usage = {0};
  while (wait4(pid, &status, 0, &usage) < 0 && errno == EINTR) {
  }
  alarm(0);
  gettimeofday(&ended, NULL);
  remove_tree(tmp);
  // For the caller's log: how long Java ran, and the most memory it held.
  // (ru_maxrss is in bytes on macOS, kilobytes elsewhere.)
#if defined(__APPLE__)
  double peak = (double)usage.ru_maxrss / (1024.0 * 1024.0);
#else
  double peak = (double)usage.ru_maxrss / 1024.0;
#endif
  fprintf(stderr, "office-convert: Java ran %.2f s, peak memory %.0f MB\n",
          (double)(ended.tv_sec - began.tv_sec) + (ended.tv_usec - began.tv_usec) / 1e6, peak);

  if (too_long) return fail(kTooLong, "it took too long and was stopped", in);
  if (stopped) return kStopped;
  if (WIFSIGNALED(status)) return fail(kFailed, "Java ended unexpectedly", strsignal(WTERMSIG(status)));
  int code = WEXITSTATUS(status);
  if (code == 100 + kCantStart) return kCantStart;
  if (code == 0) {
    if (stat(out, &st) != 0 || st.st_size == 0) return fail(kFailed, "nothing was written", out);
    return kDone;
  }
  // The converter: 1 a file failed or was skipped; 2 a mistake in its
  // arguments, which are this program's, so a fault here. Anything else
  // (Java stopping on its own, out of memory) is a file it couldn't do.
  if (code == 2) return fail(kCantStart, "the converter refused its arguments", NULL);
  if (code != 1) fprintf(stderr, "office-convert: Java ended with status %d\n", code);
  return kFailed;
}

int main(int argc, char **argv) {
  const char *usage =
      "Use: office-convert to-pdf <document> <out.pdf>\n"
      "     office-convert from-pdf <in.pdf> <out.docx|.pptx|.xlsx|.odt|.odp|.ods|.rtf|.txt>\n"
      "     office-convert to-pdfa <1a|1b|2a|2b|2u|3a|3b|3u|4> <in.pdf> <out.pdf>\n"
      "     office-convert --version";
  if (argc == 2 && strcmp(argv[1], "--version") == 0) {
    puts(VERSION);
    return kDone;
  }
  if (locate() != 0) return fail(kCantStart, "can't find where this program is", NULL);
  make_profile();
  if (argc == 2 && strcmp(argv[1], "sandbox-profile") == 0) {
    puts(profile);
    return kDone;
  }
  if (argc == 3 && strcmp(argv[1], "check-network") == 0) {
    int connect = check_network(argv[2]);
    return connect == kDone ? check_lookup() : connect;
  }
  int mode = -1;
  const char *level = NULL;
  if (argc == 4 && strcmp(argv[1], "to-pdf") == 0) mode = kToPdf;
  if (argc == 4 && strcmp(argv[1], "from-pdf") == 0) mode = kFromPdf;
  if (argc == 5 && strcmp(argv[1], "to-pdfa") == 0) {
    static const char *levels[] = {"1a", "1b", "2a", "2b", "2u", "3a", "3b", "3u", "4"};
    for (size_t i = 0; i < sizeof levels / sizeof *levels; i++) {
      if (strcmp(argv[2], levels[i]) == 0) level = levels[i];
    }
    if (level) mode = kToPdfa;
  }
  // A path that looks like an option is a mistake: the converter would
  // read it as one.
  const char *in = mode < 0 ? "" : argv[argc - 2], *out = mode < 0 ? "" : argv[argc - 1];
  if (mode < 0 || in[0] == '-' || out[0] == '-' || !in[0] || !out[0]) {
    fprintf(stderr, "%s\n", usage);
    return kUsage;
  }
  return convert(mode, level, in, out);
}
