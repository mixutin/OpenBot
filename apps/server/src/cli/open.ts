/** Open a URL in the default browser on Windows, macOS or Linux. */
import { spawn } from "node:child_process";

export function openInBrowser(url: string): Promise<boolean> {
  const [command, args] =
    process.platform === "win32"
      ? // rundll32 avoids cmd.exe, which would treat "&" in the URL as a command separator.
        ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args as string[], { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
