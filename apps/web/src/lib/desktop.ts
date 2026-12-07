/**
 * Desktop app integration (window.openbotDesktop, only inside the Electron shell):
 * native notifications for mentions and direct messages, the unread badge on the
 * Dock or taskbar, and opening the conversation when a notification is clicked.
 */
import { getState, subscribe } from "../state/store";
import { navigate } from "./router";

function bridge(): OpenbotDesktop | undefined {
  return typeof window !== "undefined" ? window.openbotDesktop : undefined;
}

export function notifyDesktop(title: string, body: string, options: OpenbotNotifyOptions): void {
  const d = bridge();
  if (!d) return;
  d.notify(title, body, options).catch(() => {
    /* notifications are best effort */
  });
}

/**
 * Badge count: messages waiting for you, i.e. mentions plus messages in direct
 * and group chats (the same things that raise a notification).
 */
function badgeCount(): number {
  let n = 0;
  for (const c of Object.values(getState().channels)) if (!c.archived) n += c.mentionCount;
  return n;
}

let started = false;

export function startDesktopBridge(): void {
  const d = bridge();
  if (!d || started) return;
  started = true;
  let last = -1;
  const sync = () => {
    const n = badgeCount();
    if (n === last) return;
    last = n;
    d.setBadge(n).catch(() => {
      /* best effort */
    });
  };
  sync();
  subscribe(sync);
  d.onNotificationClick(({ path }) => {
    if (path && path.startsWith("/")) navigate(path);
    window.focus();
  });
}
