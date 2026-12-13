// SPDX-License-Identifier: MIT
// offlane-raw: reads one camera RAW file with LibRaw, for Offlane.
//
//   offlane-raw --version
//   offlane-raw identify <file>                    its details, as JSON
//   offlane-raw preview <file> <out.jpg>           the largest JPEG in it
//   offlane-raw render <file> <out.tiff> [--half]  the picture, 16-bit Display P3
//
// Each answer is one line of JSON on standard output. Errors are one line on
// standard error, never with a path, and an exit code:
//   0 done, 1 other, 2 camera or compression not supported, 3 damaged or not
//   a RAW file, 4 too big, 5 cancelled, 6 no JPEG preview.
// Progress is {"progress":0.4} lines on standard error. SIGTERM and SIGINT
// cancel. An output is always a new file, and removed if anything fails.
//
// The file comes from anyone, so it is read as hostile: sizes are refused
// before anything is decoded, time is limited, and on a Mac the program gives
// up the network and starting programs before it opens the file. What memory
// it may use is bounded by the limits on the file and the picture's size and
// LibRaw's own limit on RAW data; macOS has no working limit to set besides.
#include <fcntl.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <memory>
#include <new>
#include <string>
#include <vector>

#include "libraw/libraw.h"

#if defined(__APPLE__)
extern "C" int sandbox_init(const char *profile, uint64_t flags, char **error);
extern "C" void sandbox_free_error(char *error);
#endif

namespace {

constexpr const char *kVersion = "offlane-raw 2 (LibRaw 0.22.3)";
constexpr uint64_t kMaxFile = 1ull << 30;
constexpr uint64_t kMaxPixels = 268402689;  // as Offlane's other decoders
constexpr unsigned kMaxRawMemoryMb = 4096;

enum Exit { kDone, kOther, kUnsupported, kDamaged, kTooBig, kCancelled, kNoPreview };

struct Failure {
  Exit code;
  const char *why;
};

std::atomic<bool> cancelled{false};
static_assert(std::atomic<bool>::is_always_lock_free, "set in a signal handler");
/** The output not yet whole, for a stop that can't wait; null when none. */
std::atomic<const char *> unfinished{nullptr};
static_assert(std::atomic<const char *>::is_always_lock_free, "read in a signal handler");

/** A stop is noticed between steps. Some of LibRaw's take seconds and never
 *  look, so half a second later the program ends where it is, leaving
 *  nothing: only calls allowed in a signal handler are made. */
extern "C" void onStop(int) {
  if (cancelled.exchange(true)) return;
  struct itimerval soon = {};
  soon.it_value.tv_usec = 500000;
  setitimer(ITIMER_REAL, &soon, nullptr);
}
extern "C" void onLate(int) {
  if (const char *path = unfinished.load()) unlink(path);
  constexpr char said[] = "Cancelled.\n";
  if (write(STDERR_FILENO, said, sizeof said - 1) < 0) _exit(5);
  _exit(5);
}

[[noreturn]] void fail(Exit code) {
  static const char *const words[] = {"",
                                      "The file couldn't be read.",
                                      "This camera or compression isn't supported.",
                                      "The file is damaged, or isn't a camera RAW file.",
                                      "The file or its picture is too big.",
                                      "Cancelled.",
                                      "The file has no JPEG preview."};
  throw Failure{code, words[code]};
}

// --- JSON -------------------------------------------------------------------

/** Text from a file as a JSON string: at most 200 characters, control
 *  characters and anything that isn't UTF-8 left out; null if empty. */
std::string text(const char *bytes, size_t size) {
  const auto *s = reinterpret_cast<const unsigned char *>(bytes);
  size = strnlen(bytes, size);
  std::string out;
  int count = 0;
  bool any = false;
  for (size_t i = 0; i < size && count < 200;) {
    const unsigned char c = s[i];
    int more = c < 0x80 ? 0 : c >= 0xc2 && c <= 0xdf ? 1 : (c & 0xf0) == 0xe0 ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : -1;
    if (more < 0 || i + more >= size) {
      i++;
      continue;
    }
    uint32_t point = more == 0 ? c : c & (0x3f >> more);
    bool good = true;
    for (int k = 1; k <= more; k++) {
      good = good && (s[i + k] & 0xc0) == 0x80;
      point = point << 6 | (s[i + k] & 0x3f);
    }
    if (!good || (more == 2 && (point < 0x800 || (point >= 0xd800 && point < 0xe000))) ||
        (more == 3 && (point < 0x10000 || point > 0x10ffff))) {
      i++;
      continue;
    }
    if (point >= 0x20 && point != 0x7f && !(point >= 0x80 && point < 0xa0)) {
      // Spaces before the first letter are dropped.
      if (any || c != ' ') {
        if (c == '"' || c == '\\') out += '\\';
        out.append(bytes + i, more + 1);
        any = true;
        count++;
      }
    }
    i += more + 1;
  }
  while (!out.empty() && out.back() == ' ') out.pop_back();
  return out.empty() ? "null" : '"' + out + '"';
}

/** A number above zero, or null. */
std::string number(double value) {
  if (!std::isfinite(value) || value <= 0) return "null";
  char buffer[40];
  snprintf(buffer, sizeof buffer, "%.7g", value);
  return buffer;
}

void progress(double part) {
  fprintf(stderr, "{\"progress\":%.2f}\n", part);
}

// --- Files ------------------------------------------------------------------

/** The file to read, mapped: a plain file within the size limit. */
class Input {
 public:
  explicit Input(const char *path) {
    // Without waiting, so a pipe in the file's place can't hold this up.
    fd_ = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    struct stat info;
    if (fd_ < 0 || fstat(fd_, &info) != 0 || !S_ISREG(info.st_mode)) fail(kOther);
    if (static_cast<uint64_t>(info.st_size) > kMaxFile) fail(kTooBig);
    if (info.st_size < 64) fail(kDamaged);
    size = static_cast<size_t>(info.st_size);
    void *map = mmap(nullptr, size, PROT_READ, MAP_PRIVATE, fd_, 0);
    if (map == MAP_FAILED) fail(kOther);
    data = static_cast<const uint8_t *>(map);
  }
  ~Input() {
    if (data) munmap(const_cast<uint8_t *>(data), size);
    if (fd_ >= 0) close(fd_);
  }
  Input(const Input &) = delete;
  Input &operator=(const Input &) = delete;
  const uint8_t *data = nullptr;
  size_t size = 0;

 private:
  int fd_ = -1;
};

/** A new file: never one that was there, and removed unless kept. */
class Output {
 public:
  explicit Output(const char *path) : path_(path) {
    fd_ = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd_ < 0) throw Failure{kOther, "The output couldn't be made."};
    unfinished = path_.c_str();
  }
  ~Output() {
    if (fd_ >= 0) close(fd_);
    if (!kept_) unlink(path_.c_str());
    unfinished = nullptr;
  }
  Output(const Output &) = delete;
  Output &operator=(const Output &) = delete;

  void write(const void *bytes, size_t size) {
    const auto *at = static_cast<const uint8_t *>(bytes);
    while (size > 0) {
      if (cancelled) fail(kCancelled);
      const ssize_t done = ::write(fd_, at, size < (8u << 20) ? size : (8u << 20));
      if (done < 0 && errno == EINTR) continue;
      if (done <= 0) throw Failure{kOther, "The output couldn't be written."};
      at += done;
      size -= static_cast<size_t>(done);
    }
  }
  void keep() {
    const int fd = fd_;
    fd_ = -1;
    if (close(fd) != 0) throw Failure{kOther, "The output couldn't be written."};
    unfinished = nullptr;
    kept_ = true;
  }

 private:
  std::string path_;
  int fd_ = -1;
  bool kept_ = false;
};

// --- LibRaw -----------------------------------------------------------------

/** Ends with the right code if LibRaw's answer is an error. `opening` is
 *  while the file is being recognised, when not knowing it means it isn't a
 *  RAW file; after that it means this kind can't be decoded. */
void check(int result, bool opening = false) {
  if (cancelled) fail(kCancelled);
  switch (result) {
    case LIBRAW_SUCCESS:
      return;
    case LIBRAW_FILE_UNSUPPORTED:
      fail(opening ? kDamaged : kUnsupported);
    case LIBRAW_NOT_IMPLEMENTED:
      fail(kUnsupported);
    case LIBRAW_TOO_BIG:
    case LIBRAW_UNSUFFICIENT_MEMORY:
    case LIBRAW_MEMPOOL_OVERFLOW:
      fail(kTooBig);
    case LIBRAW_CANCELLED_BY_CALLBACK:
      fail(kCancelled);
    case LIBRAW_DATA_ERROR:
    case LIBRAW_IO_ERROR:
    case LIBRAW_BAD_CROP:
      fail(kDamaged);
    default:
      fail(result > 0 ? kOther : opening ? kDamaged : kOther);
  }
}

/** What LibRaw calls as it works: stops it when cancelled, and says how far
 *  it is. Its steps aren't of equal length, so each is given its place. */
int onProgress(void *data, enum LibRaw_progress stage, int iteration, int expected) {
  if (cancelled) return 1;
  auto *last = static_cast<double *>(data);
  if (!last) return 0;
  double from = 0, to = 0;
  if (stage <= LIBRAW_PROGRESS_LOAD_RAW) {
    from = 0.02, to = 0.3;
  } else if (stage < LIBRAW_PROGRESS_INTERPOLATE) {
    from = 0.3, to = 0.4;
  } else if (stage == LIBRAW_PROGRESS_INTERPOLATE) {
    from = 0.4, to = 0.8;
  } else {
    from = 0.8, to = 0.9;
  }
  const double now = from + (to - from) * (expected > 0 ? static_cast<double>(iteration) / expected : 0);
  if (now >= *last + 0.05) {
    *last = now;
    progress(now);
  }
  return 0;
}

/** Set when the file ended before its picture did. */
void onDataError(void *data, const char *, const INT64 offset) {
  if (offset < 0) *static_cast<bool *>(data) = true;
}

void limitRaw(LibRaw &raw) {
  raw.imgdata.rawparams.max_raw_memory_mb = kMaxRawMemoryMb;
}

void openRaw(LibRaw &raw, const uint8_t *data, size_t size, uint64_t maxPixels) {
  check(raw.open_buffer(data, size), true);
  const auto &s = raw.imgdata.sizes;
  if (static_cast<uint64_t>(s.raw_width) * s.raw_height > maxPixels ||
      static_cast<uint64_t>(s.width) * s.height > maxPixels) {
    fail(kTooBig);
  }
  // The frame the maker states, where the file gives one: the second is a
  // DNG's default crop, taken first.
  raw.adjust_to_raw_inset_crop(3);
}

/** EXIF's orientation for LibRaw's turn. */
int orientationOf(int flip) {
  return flip == 3 ? 3 : flip == 5 ? 8 : flip == 6 ? 6 : 1;
}

bool isJpeg(const void *data, size_t size) {
  const auto *b = static_cast<const uint8_t *>(data);
  return data && size > 4 && b[0] == 0xff && b[1] == 0xd8;
}

/** A JPEG's size, from its frame header; false if it has none. */
bool jpegSize(const uint8_t *b, size_t size, unsigned &width, unsigned &height) {
  if (!isJpeg(b, size)) return false;
  for (size_t at = 2; at + 9 < size;) {
    if (b[at] != 0xff) return false;
    const uint8_t marker = b[at + 1];
    if (marker == 0xff) {
      at++;
      continue;
    }
    if (marker == 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker == 0xd9 || marker == 0xda) return false;
    const size_t length = static_cast<size_t>(b[at + 2]) << 8 | b[at + 3];
    if (length < 2) return false;
    if (marker >= 0xc0 && marker <= 0xcf && marker != 0xc4 && marker != 0xc8 && marker != 0xcc) {
      height = static_cast<unsigned>(b[at + 5]) << 8 | b[at + 6];
      width = static_cast<unsigned>(b[at + 7]) << 8 | b[at + 8];
      return width > 0 && height > 0;
    }
    at += 2 + length;
  }
  return false;
}

struct Preview {
  unsigned width, height;
  int orientation;
  const char *format;
  uint64_t bytes;
  int index;
};

/**
 * How a preview of `width` × `height` must be turned. A preview that says
 * nothing of it reads as 0, as one that says "upright" does, so where the
 * picture itself is turned its shape tells: one as wide as the picture is
 * before it is turned is turned with it.
 */
int turnOf(const libraw_image_sizes_t &s, int own, unsigned width, unsigned height) {
  if (own != 0 && own != 0xffff) return orientationOf(own);
  const bool upright = (s.flip == 5 || s.flip == 6) && s.width != s.height && width != height &&
                       (s.width > s.height) != (width > height);
  return upright ? 1 : orientationOf(s.flip);
}

/** The pictures saved in the file. A JPEG's size is read from the JPEG
 *  itself, as what the file says of it is often missing or wrong. */
std::vector<Preview> previewsOf(LibRaw &raw, const uint8_t *data, size_t size) {
  std::vector<Preview> found;
  const auto &list = raw.imgdata.thumbs_list;
  const int count = list.thumbcount < LIBRAW_THUMBNAIL_MAXCOUNT ? list.thumbcount : LIBRAW_THUMBNAIL_MAXCOUNT;
  for (int i = 0; i < count; i++) {
    const auto &item = list.thumblist[i];
    Preview one{item.twidth, item.theight, 1, "other", item.tlength, i};
    const bool inside = item.toffset >= 0 && static_cast<uint64_t>(item.toffset) < size &&
                        item.tlength <= size - static_cast<uint64_t>(item.toffset);
    switch (item.tformat) {
      case LIBRAW_INTERNAL_THUMBNAIL_JPEG:
        // Not a JPEG after all (an H.265 picture, say) is "other".
        if (inside && jpegSize(data + item.toffset, item.tlength, one.width, one.height)) one.format = "jpeg";
        break;
      case LIBRAW_INTERNAL_THUMBNAIL_KODAK_THUMB:
      case LIBRAW_INTERNAL_THUMBNAIL_KODAK_YCBCR:
      case LIBRAW_INTERNAL_THUMBNAIL_KODAK_RGB:
      case LIBRAW_INTERNAL_THUMBNAIL_LAYER:
      case LIBRAW_INTERNAL_THUMBNAIL_ROLLEI:
      case LIBRAW_INTERNAL_THUMBNAIL_PPM:
      case LIBRAW_INTERNAL_THUMBNAIL_PPM16:
      case LIBRAW_INTERNAL_THUMBNAIL_DNG_YCBCR:
        one.format = "bitmap";
        break;
      default:
        break;
    }
    one.orientation = turnOf(raw.imgdata.sizes, item.tflip, one.width, one.height);
    found.push_back(one);
  }
  return found;
}

std::string gpsOf(const libraw_gps_info_t &gps) {
  if (!gps.gpsparsed) return "null";
  const auto degrees = [](const float *dms) { return dms[0] + dms[1] / 60.0 + dms[2] / 3600.0; };
  double lat = degrees(gps.latitude), lon = degrees(gps.longitude), alt = gps.altitude;
  if (gps.latref == 'S') lat = -lat;
  if (gps.longref == 'W') lon = -lon;
  if (gps.altref == 1) alt = -alt;
  if (!std::isfinite(lat) || !std::isfinite(lon) || std::fabs(lat) > 90 || std::fabs(lon) > 180 ||
      (lat == 0 && lon == 0)) {
    return "null";
  }
  char buffer[120];
  if (std::isfinite(alt) && std::fabs(alt) < 100000) {
    snprintf(buffer, sizeof buffer, "{\"lat\":%.7f,\"lon\":%.7f,\"alt\":%.2f}", lat, lon, alt);
  } else {
    snprintf(buffer, sizeof buffer, "{\"lat\":%.7f,\"lon\":%.7f,\"alt\":null}", lat, lon);
  }
  return buffer;
}

/** The camera's own clock. The time zone is set to UTC before anything is
 *  read, so LibRaw's reading of the clock and this undoing of it agree. */
std::string takenOf(time_t timestamp) {
  struct tm t;
  if (timestamp <= 0 || !gmtime_r(&timestamp, &t) || t.tm_year < 70 || t.tm_year > 8099) return "null";
  char buffer[40];
  strftime(buffer, sizeof buffer, "\"%Y-%m-%dT%H:%M:%S\"", &t);
  return buffer;
}

std::string identify(LibRaw &raw, const uint8_t *data, size_t size, uint64_t maxPixels) {
  limitRaw(raw);
  raw.set_progress_handler(onProgress, nullptr);
  openRaw(raw, data, size, maxPixels);
  const std::vector<Preview> previews = previewsOf(raw, data, size);
  libraw_decoder_info_t decoder{};
  raw.get_decoder_info(&decoder);
  const char *name = decoder.decoder_name ? decoder.decoder_name : "";
  const bool decodable = *name && !(decoder.decoder_flags & LIBRAW_DECODER_UNSUPPORTED_FORMAT) &&
                         !(decoder.decoder_flags & LIBRAW_DECODER_NOTSET) && !strstr(name, "nikon_he_");
  check(raw.adjust_sizes_info_only());
  const auto &d = raw.imgdata;
  const auto &id = d.idata;

  std::string out = "{\"make\":" + text(id.make, sizeof id.make) + ",\"model\":" + text(id.model, sizeof id.model) +
                    ",\"lens\":" + text(d.lens.Lens, sizeof d.lens.Lens) + ",\"iso\":" + number(d.other.iso_speed) +
                    ",\"shutter\":" + number(d.other.shutter) + ",\"aperture\":" + number(d.other.aperture) +
                    ",\"focalLength\":" + number(d.other.focal_len) + ",\"takenAt\":" + takenOf(d.other.timestamp) +
                    ",\"gps\":" + gpsOf(d.other.parsed_gps) + ",\"width\":" + std::to_string(d.sizes.iwidth) +
                    ",\"height\":" + std::to_string(d.sizes.iheight) +
                    ",\"orientation\":" + std::to_string(orientationOf(d.sizes.flip)) + ",\"previews\":[";
  for (size_t i = 0; i < previews.size(); i++) {
    const Preview &p = previews[i];
    out += std::string(i ? "," : "") + "{\"width\":" + std::to_string(p.width) +
           ",\"height\":" + std::to_string(p.height) + ",\"format\":\"" + p.format +
           "\",\"bytes\":" + std::to_string(p.bytes) + "}";
  }
  return out + "],\"decodable\":" + (decodable ? "true" : "false") + ",\"decoder\":" + text(name, strlen(name)) + "}";
}

/** The largest JPEG, as it is in the file. */
Preview largestJpeg(LibRaw &raw, const uint8_t *data, size_t size, uint64_t maxPixels) {
  limitRaw(raw);
  raw.set_progress_handler(onProgress, nullptr);
  openRaw(raw, data, size, maxPixels);
  const Preview *best = nullptr;
  const std::vector<Preview> previews = previewsOf(raw, data, size);
  for (const Preview &one : previews) {
    if (strcmp(one.format, "jpeg") != 0) continue;
    if (!best || static_cast<uint64_t>(one.width) * one.height > static_cast<uint64_t>(best->width) * best->height) {
      best = &one;
    }
  }
  if (!best) fail(kNoPreview);
  return *best;
}

// --- The picture --------------------------------------------------------------

void put16(std::string &out, uint32_t value, bool big) {
  const char bytes[2] = {static_cast<char>(big ? value >> 8 : value), static_cast<char>(big ? value : value >> 8)};
  out.append(bytes, 2);
}
void put32(std::string &out, uint32_t value, bool big) {
  put16(out, big ? value >> 16 : value & 0xffff, big);
  put16(out, big ? value & 0xffff : value >> 16, big);
}

/** A small Display P3 profile (ICC version 4): the colours macOS itself gives
 *  a RAW file, wider than sRGB's, with sRGB's curve. Made here from the
 *  standard's own numbers, so none has to be shipped. */
std::string p3Profile() {
  const auto words = [](const char *said) {
    std::string tag("mluc\0\0\0\0", 8);
    put32(tag, 1, true);
    put32(tag, 12, true);
    tag += "enUS";
    put32(tag, static_cast<uint32_t>(strlen(said) * 2), true);
    put32(tag, 28, true);
    for (const char *c = said; *c; c++) put16(tag, static_cast<unsigned char>(*c), true);
    return tag;
  };
  const auto fixed = [](const char *type, std::initializer_list<double> values) {
    std::string tag(type, 4);
    tag.append(4, '\0');
    for (double v : values) put32(tag, static_cast<uint32_t>(static_cast<int32_t>(std::lround(v * 65536))), true);
    return tag;
  };
  std::string curve("para\0\0\0\0\0\3\0\0", 12);
  for (double v : {2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045}) {
    put32(curve, static_cast<uint32_t>(std::lround(v * 65536)), true);
  }
  const std::pair<const char *, std::string> tags[] = {
      {"desc", words("Display P3")},
      {"cprt", words("No copyright, use freely")},
      {"wtpt", fixed("XYZ ", {0.9642, 1.0, 0.8249})},
      {"chad", fixed("sf32", {1.0479, 0.0229, -0.0502, 0.0296, 0.9904, -0.0171, -0.0092, 0.0151, 0.7519})},
      {"rXYZ", fixed("XYZ ", {0.5151, 0.2412, -0.0011})},
      {"gXYZ", fixed("XYZ ", {0.2920, 0.6922, 0.0419})},
      {"bXYZ", fixed("XYZ ", {0.1571, 0.0666, 0.7841})},
      {"rTRC", curve},
      {"gTRC", curve},
      {"bTRC", curve},
  };
  const uint32_t count = sizeof tags / sizeof *tags;
  std::string table, body;
  put32(table, count, true);
  for (const auto &[name, value] : tags) {
    table += name;
    put32(table, static_cast<uint32_t>(128 + 4 + 12 * count + body.size()), true);
    put32(table, static_cast<uint32_t>(value.size()), true);
    body += value;
    body.append((4 - body.size() % 4) % 4, '\0');
  }
  std::string head;
  put32(head, static_cast<uint32_t>(128 + table.size() + body.size()), true);
  put32(head, 0, true);
  put32(head, 0x04300000, true);
  head += "mntrRGB XYZ ";
  for (int v : {2026, 1, 1, 0, 0, 0}) put16(head, v, true);
  head += "acsp";
  head.append(128 - head.size(), '\0');
  for (int i = 0; i < 3; i++) {
    std::string white;
    put32(white, static_cast<uint32_t>(std::lround((i == 0 ? 0.9642 : i == 1 ? 1.0 : 0.8249) * 65536)), true);
    head.replace(68 + 4 * i, 4, white);
  }
  return head + table + body;
}

/** A TIFF's first bytes, up to where one strip of 16-bit RGB follows. */
std::string tiffHead(uint32_t width, uint32_t height) {
  const std::string profile = p3Profile();
  struct Field {
    uint16_t tag, type;
    uint32_t count, value;
  };
  constexpr uint32_t fields = 14, at = 8, ifd = 2 + fields * 12 + 4;
  const uint32_t extra = at + ifd;
  const uint32_t pixels = static_cast<uint32_t>((extra + 6 + 16 + profile.size() + 15) / 16 * 16);
  const Field list[fields] = {{254, 4, 1, 0},
                              {256, 4, 1, width},
                              {257, 4, 1, height},
                              {258, 3, 3, extra},
                              {259, 3, 1, 1},
                              {262, 3, 1, 2},
                              {273, 4, 1, pixels},
                              {277, 3, 1, 3},
                              {278, 4, 1, height},
                              {279, 4, 1, width * height * 6},
                              {282, 5, 1, extra + 6},
                              {283, 5, 1, extra + 14},
                              {296, 3, 1, 2},
                              {34675, 7, static_cast<uint32_t>(profile.size()), extra + 22}};
  std::string out("II*\0", 4);
  put32(out, at, false);
  put16(out, fields, false);
  for (const Field &f : list) {
    put16(out, f.tag, false);
    put16(out, f.type, false);
    put32(out, f.count, false);
    put32(out, f.value, false);
  }
  put32(out, 0, false);
  for (int i = 0; i < 3; i++) put16(out, 16, false);
  for (int i = 0; i < 2; i++) put32(out, 72, false), put32(out, 1, false);
  out += profile;
  out.append(pixels - out.size(), '\0');
  return out;
}

struct Picture {
  uint32_t width = 0, height = 0;
  std::vector<uint8_t> pixels;  // 16-bit RGB in this computer's order
};

// --- Finishing ----------------------------------------------------------------

/** One channel of a band of rows. */
using Plane = std::vector<float>;

/** `in` averaged over a square of `r` pixels each way, edges held to what is
 *  there. `sums` is working room. */
void boxMean(const Plane &in, Plane &out, int width, int height, int r, std::vector<double> &sums) {
  Plane across(in.size());
  for (int y = 0; y < height; y++) {
    const float *from = &in[static_cast<size_t>(y) * width];
    float *to = &across[static_cast<size_t>(y) * width];
    double sum = 0;
    int count = 0;
    for (int x = 0; x < r && x < width; x++) sum += from[x], count++;
    for (int x = 0; x < width; x++) {
      if (x + r < width) sum += from[x + r], count++;
      if (x - r - 1 >= 0) sum -= from[x - r - 1], count--;
      to[x] = static_cast<float>(sum / count);
    }
  }
  sums.assign(width, 0);
  int count = 0;
  const auto row = [&](int y, double sign) {
    const float *from = &across[static_cast<size_t>(y) * width];
    for (int x = 0; x < width; x++) sums[x] += sign * from[x];
    count += sign > 0 ? 1 : -1;
  };
  out.resize(in.size());
  for (int y = 0; y < r && y < height; y++) row(y, 1);
  for (int y = 0; y < height; y++) {
    if (y + r < height) row(y + r, 1);
    if (y - r - 1 >= 0) row(y - r - 1, -1);
    float *to = &out[static_cast<size_t>(y) * width];
    for (int x = 0; x < width; x++) to[x] = static_cast<float>(sums[x] / count);
  }
}

constexpr int kTones = 16;

/** How much the picture's lightness and its two colour channels vary where
 *  nothing is there to see, from dark to light: its noise, as variances. */
struct Noise {
  float light[kTones], blue[kTones], red[kTones];
};

/** The variance at lightness `y`, between the two nearest tones. */
float noiseAt(const float *table, float y) {
  const float at = std::min(std::max(y * kTones - 0.5f, 0.0f), kTones - 1.0f);
  const int low = std::min(static_cast<int>(at), kTones - 2);
  return table[low] + (table[low + 1] - table[low]) * (at - low);
}

void channels(const uint16_t *v, float &y, float &b, float &r) {
  const float red = v[0] / 65535.0f, green = v[1] / 65535.0f, blue = v[2] / 65535.0f;
  y = 0.25f * red + 0.65f * green + 0.10f * blue;
  b = blue - y;
  r = red - y;
}

/** The noise, read off the plainest blocks of the picture at each tone. */
Noise noiseOf(const uint16_t *pixels, int width, int height) {
  constexpr int side = 8;
  const int step = std::max(side, static_cast<int>(std::sqrt(static_cast<double>(width) * height / 120000)));
  std::vector<float> found[3][kTones];
  for (int y = 0; y + side <= height; y += step) {
    for (int x = 0; x + side <= width; x += step) {
      double sum[3] = {}, square[3] = {};
      bool clipped = false;
      for (int j = 0; j < side; j++) {
        for (int i = 0; i < side; i++) {
          const uint16_t *v = pixels + (static_cast<size_t>(y + j) * width + x + i) * 3;
          for (int c = 0; c < 3; c++) clipped = clipped || v[c] == 0 || v[c] >= 65000;
          float of[3];
          channels(v, of[0], of[1], of[2]);
          for (int c = 0; c < 3; c++) sum[c] += of[c], square[c] += static_cast<double>(of[c]) * of[c];
        }
      }
      if (clipped) continue;
      constexpr double n = side * side;
      const int tone = std::min(kTones - 1, std::max(0, static_cast<int>(sum[0] / n * kTones)));
      for (int c = 0; c < 3; c++) {
        found[c][tone].push_back(static_cast<float>(std::max(0.0, square[c] / n - sum[c] / n * (sum[c] / n))));
      }
    }
  }
  Noise out{};
  float *tables[3] = {out.light, out.blue, out.red};
  for (int c = 0; c < 3; c++) {
    float known[kTones];
    for (int t = 0; t < kTones; t++) {
      auto &list = found[c][t];
      known[t] = -1;
      if (list.size() < 40) continue;
      const size_t at = list.size() / 10;
      std::nth_element(list.begin(), list.begin() + at, list.end());
      known[t] = list[at];
    }
    // A tone with too little to go by takes its nearest neighbour's.
    for (int t = 0; t < kTones; t++) {
      tables[c][t] = 0;
      for (int d = 0; d < kTones; d++) {
        const int at = t - d >= 0 && known[t - d] >= 0 ? t - d : t + d;
        if (at < kTones && known[at] >= 0) {
          tables[c][t] = known[at];
          break;
        }
      }
    }
  }
  return out;
}

/**
 * Colour noise taken out and fine detail brought up, as a camera or macOS
 * does when it develops a RAW file; LibRaw leaves both to its caller.
 *
 * The colour is smoothed along the lines of the lightness (a guided filter),
 * and what that took away is put back wherever it is more than the noise
 * measured for that tone, so real colour edges stay. The lightness keeps its
 * grain, and is sharpened only where it varies by more than its noise.
 *
 * Works a band of rows at a time, so it needs little memory besides.
 */
void finish(uint16_t *pixels, int width, int height, bool colour) {
  // How far over its noise colour must vary to be left as it is, how far over
  // its own the lightness must for colour to follow it, and how much of the
  // fine detail is added again. Chosen on pictures whose true colours were
  // known, then beside macOS's own pictures of the same files.
  constexpr float kColour = 3, kLead = 2, kSharpen = 0.5f;
  constexpr int radius = 4, kBand = 256, margin = 2 * radius + 4;
  const Noise noise = noiseOf(pixels, width, height);
  const size_t stride = static_cast<size_t>(width) * 3;
  std::vector<uint16_t> above;  // the rows over this band, as they were
  std::vector<double> sums;
  Plane y, b, r, meanY, meanC, work, a, o, kept, local;
  for (int from = 0; from < height; from += kBand) {
    if (cancelled) fail(kCancelled);
    const int rows = std::min(kBand, height - from);
    const int top = std::min(margin, from), bottom = std::min(margin, height - from - rows);
    const int tall = top + rows + bottom;
    const size_t count = static_cast<size_t>(tall) * width;
    y.resize(count), b.resize(count), r.resize(count), work.resize(count), a.resize(count), o.resize(count);
    for (int j = 0; j < tall; j++) {
      const uint16_t *line = j < top ? above.data() + (above.size() - static_cast<size_t>(top - j) * stride)
                                     : pixels + static_cast<size_t>(from - top + j) * stride;
      for (int x = 0; x < width; x++) {
        const size_t i = static_cast<size_t>(j) * width + x;
        channels(line + x * 3, y[i], b[i], r[i]);
      }
    }
    above.assign(pixels + static_cast<size_t>(std::max(0, from + rows - margin)) * stride,
                 pixels + static_cast<size_t>(from + rows) * stride);

    if (colour) {
      boxMean(y, meanY, width, tall, radius, sums);
      Plane varY;
      for (size_t i = 0; i < count; i++) work[i] = y[i] * y[i];
      boxMean(work, varY, width, tall, radius, sums);
      for (size_t i = 0; i < count; i++) varY[i] = std::max(0.0f, varY[i] - meanY[i] * meanY[i]);
      const std::pair<Plane *, const float *> both[] = {{&b, noise.blue}, {&r, noise.red}};
      for (const auto &[channel, table] : both) {
        Plane &c = *channel;
        boxMean(c, meanC, width, tall, radius, sums);
        for (size_t i = 0; i < count; i++) work[i] = c[i] * y[i];
        boxMean(work, kept, width, tall, radius, sums);
        for (size_t i = 0; i < count; i++) {
          const float room = kLead * noiseAt(noise.light, meanY[i]) + 1e-7f;
          a[i] = (kept[i] - meanC[i] * meanY[i]) / (varY[i] + room);
          o[i] = meanC[i] - a[i] * meanY[i];
        }
        boxMean(a, kept, width, tall, radius, sums);
        boxMean(o, local, width, tall, radius, sums);
        for (size_t i = 0; i < count; i++) {
          o[i] = kept[i] * y[i] + local[i];
          a[i] = c[i] - o[i];
          work[i] = a[i] * a[i];
        }
        boxMean(work, local, width, tall, 2, sums);
        for (size_t i = 0; i < count; i++) {
          const float bound = kColour * noiseAt(table, y[i]);
          const float keep = local[i] > bound ? (local[i] - bound) / local[i] : 0;
          c[i] = o[i] + keep * a[i];
        }
      }
    }

    // A Gaussian of 0.8 pixels taken from the lightness leaves its detail.
    {
      constexpr float k[3] = {0.4968f, 0.2274f, 0.0218f};
      const float norm = 1 / (k[0] + 2 * k[1] + 2 * k[2]);
      const auto held = [](int v, int most) { return v < 0 ? 0 : v > most ? most : v; };
      for (int j = 0; j < tall; j++) {
        const float *line = &y[static_cast<size_t>(j) * width];
        for (int x = 0; x < width; x++) {
          a[static_cast<size_t>(j) * width + x] =
              norm * (k[0] * line[x] + k[1] * (line[held(x - 1, width - 1)] + line[held(x + 1, width - 1)]) +
                      k[2] * (line[held(x - 2, width - 1)] + line[held(x + 2, width - 1)]));
        }
      }
      for (int j = 0; j < tall; j++) {
        const auto at = [&](int d) { return &a[static_cast<size_t>(held(j + d, tall - 1)) * width]; };
        const float *rowsOf[5] = {at(-2), at(-1), at(0), at(1), at(2)};
        for (int x = 0; x < width; x++) {
          const size_t i = static_cast<size_t>(j) * width + x;
          o[i] = y[i] - norm * (k[0] * rowsOf[2][x] + k[1] * (rowsOf[1][x] + rowsOf[3][x]) +
                                k[2] * (rowsOf[0][x] + rowsOf[4][x]));
          work[i] = o[i] * o[i];
        }
      }
      boxMean(work, local, width, tall, 2, sums);
    }
    for (int j = top; j < top + rows; j++) {
      uint16_t *line = pixels + static_cast<size_t>(from - top + j) * stride;
      for (int x = 0; x < width; x++) {
        const size_t i = static_cast<size_t>(j) * width + x;
        float light = y[i];
        const float grain = 0.5f * noiseAt(noise.light, y[i]);
        const float more = kSharpen * (local[i] > grain ? (local[i] - grain) / local[i] : 0) * o[i];
        light += std::min(0.08f, std::max(-0.08f, more));
        const float red = light + r[i], blue = light + b[i];
        const float green = (light - 0.25f * red - 0.10f * blue) / 0.65f;
        const auto whole = [](float v) {
          return static_cast<uint16_t>(std::lround(std::min(1.0f, std::max(0.0f, v)) * 65535));
        };
        line[x * 3] = whole(red), line[x * 3 + 1] = whole(green), line[x * 3 + 2] = whole(blue);
      }
    }
  }
}

/**
 * Decodes the picture: the camera's own white balance (daylight's if it says
 * none), DHT, highlights blended, Display P3, upright, in the maker's frame,
 * then finished (see finish). DHT came nearest the truth of LibRaw's ways on
 * pictures whose every colour was known, and leaves no purple at bright edges.
 * LibRaw's automatic brightening is off, so the same light always gives the
 * same picture; a camera that underexposes on purpose, or a DNG's baseline
 * exposure, is left as it is, darker than the camera would show it, and the
 * core matches it to the camera's own preview.
 */
Picture render(LibRaw &raw, const uint8_t *data, size_t size, bool half, uint64_t maxPixels) {
  limitRaw(raw);
  double last = 0;
  bool shortOfData = false;
  raw.set_progress_handler(onProgress, &last);
  raw.set_dataerror_handler(onDataError, &shortOfData);
  auto &p = raw.imgdata.params;
  p.use_camera_wb = 1;
  p.user_qual = 11;
  p.highlight = 2;
  p.no_auto_bright = 1;
  p.output_color = 7;
  p.output_bps = 16;
  p.gamm[0] = 1 / 2.4;
  p.gamm[1] = 12.92;
  p.half_size = half ? 1 : 0;
  openRaw(raw, data, size, maxPixels);
  // Fujifilm's own pattern has a one-pass way: beside the three passes it would
  // get, no difference could be seen or measured, in half the time.
  if (raw.imgdata.idata.filters == LIBRAW_XTRANS) p.user_qual = 2;
  check(raw.unpack());
  if (shortOfData) fail(kDamaged);
  check(raw.dcraw_process());

  int width = 0, height = 0, colors = 0, bits = 0;
  raw.get_mem_image_format(&width, &height, &colors, &bits);
  if (width <= 0 || height <= 0 || bits != 16 || (colors != 1 && colors != 3)) fail(kUnsupported);
  if (static_cast<uint64_t>(width) * height > maxPixels) fail(kTooBig);
  Picture out;
  out.width = static_cast<uint32_t>(width);
  out.height = static_cast<uint32_t>(height);
  const size_t count = static_cast<size_t>(width) * height;
  out.pixels.resize(count * 6);
  check(raw.copy_mem_image(out.pixels.data(), width * colors * 2, 0));
  if (colors == 1) {
    // A black-and-white camera's: the same in all three, from the end so
    // nothing is overwritten before it is read.
    auto *v = reinterpret_cast<uint16_t *>(out.pixels.data());
    for (size_t i = count; i-- > 0;) v[3 * i] = v[3 * i + 1] = v[3 * i + 2] = v[i];
  }
  // LibRaw's own copy isn't needed any more, and is larger than this one.
  raw.recycle();
  finish(reinterpret_cast<uint16_t *>(out.pixels.data()), width, height, colors == 3);
  return out;
}

#if !defined(OFFLANE_RAW_FUZZ)

/** Everything given up before the file is opened. */
void confine() {
  setenv("TZ", "UTC0", 1);
  tzset();
  struct rlimit none = {0, 0}, time = {300, 310};
  setrlimit(RLIMIT_CORE, &none);
  setrlimit(RLIMIT_CPU, &time);
#if defined(__APPLE__)
  // No network, and no other program. Deprecated since 10.8, yet what macOS
  // itself and browsers still use; failing to start beats running without.
  char *error = nullptr;
  if (sandbox_init("(version 1)(allow default)(deny network*)(deny process-exec*)(deny process-fork)", 0, &error) != 0) {
    if (error) sandbox_free_error(error);
    throw Failure{kOther, "The program couldn't be confined."};
  }
#endif
  struct sigaction stop = {};
  stop.sa_handler = onStop;
  sigaction(SIGTERM, &stop, nullptr);
  sigaction(SIGINT, &stop, nullptr);
  struct sigaction late = {};
  late.sa_handler = onLate;
  sigaction(SIGALRM, &late, nullptr);
  signal(SIGPIPE, SIG_IGN);
}

int run(int argc, char **argv) {
  const std::string command = argc > 1 ? argv[1] : "";
  if (command == "--version" && argc == 2) {
    puts(kVersion);
    return kDone;
  }
  const bool half = command == "render" && argc == 5 && strcmp(argv[4], "--half") == 0;
  const bool good = (command == "identify" && argc == 3) || (command == "preview" && argc == 4) ||
                    (command == "render" && (argc == 4 || half));
  // A path that looks like an option is a mistake: none is taken there.
  if (!good || argv[2][0] == '-' || (argc > 3 && argv[3][0] == '-')) {
    throw Failure{kOther, "Use: offlane-raw identify|preview|render <file> [<out>] [--half]"};
  }
  confine();
  const Input input(argv[2]);
  auto raw = std::make_unique<LibRaw>();
  std::string answer;
  if (command == "identify") {
    answer = identify(*raw, input.data, input.size, kMaxPixels);
  } else if (command == "preview") {
    const Preview best = largestJpeg(*raw, input.data, input.size, kMaxPixels);
    Output out(argv[3]);
    out.write(input.data + raw->imgdata.thumbs_list.thumblist[best.index].toffset, best.bytes);
    out.keep();
    answer = "{\"width\":" + std::to_string(best.width) + ",\"height\":" + std::to_string(best.height) +
             ",\"orientation\":" + std::to_string(best.orientation) + ",\"bytes\":" + std::to_string(best.bytes) + "}";
  } else {
    // Made first, so a place that can't be written to is found out at once.
    Output out(argv[3]);
    const Picture picture = render(*raw, input.data, input.size, half, kMaxPixels);
    raw.reset();
    progress(0.9);
    const std::string head = tiffHead(picture.width, picture.height);
    out.write(head.data(), head.size());
    out.write(picture.pixels.data(), picture.pixels.size());
    out.keep();
    answer = "{\"width\":" + std::to_string(picture.width) + ",\"height\":" + std::to_string(picture.height) + "}";
  }
  puts(answer.c_str());
  return fflush(stdout) == 0 ? kDone : kOther;
}

#endif

}  // namespace

#if defined(OFFLANE_RAW_FUZZ)

/** Every command on made-up files, with small limits. */
extern "C" int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
  if (size < 64) return 0;
  constexpr uint64_t few = 4u << 20;
  for (int command = 0; command < 3; command++) {
    auto raw = std::make_unique<LibRaw>();
    try {
      if (command == 0) identify(*raw, data, size, few);
      if (command == 1) {
        const Preview best = largestJpeg(*raw, data, size, few);
        volatile uint8_t end = data[raw->imgdata.thumbs_list.thumblist[best.index].toffset + best.bytes - 1];
        (void)end;
      }
      if (command == 2) render(*raw, data, size, true, few);
    } catch (const Failure &) {
    } catch (const std::bad_alloc &) {
    }
  }
  return 0;
}

#else

int main(int argc, char **argv) {
  Failure failure{kOther, "The file couldn't be read."};
  try {
    return run(argc, argv);
  } catch (const Failure &known) {
    failure = known;
  } catch (const std::bad_alloc &) {
    failure = {kTooBig, "There isn't enough memory for this picture."};
  } catch (...) {
  }
  fprintf(stderr, "%s\n", failure.why);
  return failure.code;
}

#endif
