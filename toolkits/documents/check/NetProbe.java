// SPDX-License-Identifier: GPL-3.0-or-later
// Tries the network from Java: a connection to a port on this Mac that is
// listening, and a name lookup. Only for checking the toolkit, never
// shipped. Exit 0 when both are refused, 1 when either got through.
//
//   java NetProbe <port>
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;

public class NetProbe {
  public static void main(String[] args) {
    int through = 0;
    try (Socket socket = new Socket()) {
      socket.connect(new InetSocketAddress(InetAddress.getLoopbackAddress(), Integer.parseInt(args[0])), 5000);
      System.out.println("connected to 127.0.0.1:" + args[0]);
      through++;
    } catch (Exception e) {
      System.out.println("refused: connect to 127.0.0.1:" + args[0] + ": " + e);
    }
    try {
      InetAddress found = InetAddress.getByName("example.com");
      System.out.println("looked up example.com: " + found.getHostAddress());
      through++;
    } catch (Exception e) {
      System.out.println("refused: look up example.com: " + e);
    }
    System.exit(through == 0 ? 0 : 1);
  }
}
