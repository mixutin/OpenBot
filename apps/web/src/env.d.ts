/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" enables the in-memory mock transport (development only). */
  readonly VITE_MOCK?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "@novnc/novnc" {
  export interface RfbOptions {
    shared?: boolean;
    credentials?: { username?: string; password?: string; target?: string };
    wsProtocols?: string[];
  }
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: RfbOptions);
    viewOnly: boolean;
    scaleViewport: boolean;
    resizeSession: boolean;
    clipViewport: boolean;
    focusOnClick: boolean;
    background: string;
    qualityLevel: number;
    compressionLevel: number;
    disconnect(): void;
    focus(): void;
    blur(): void;
    sendCtrlAltDel(): void;
    clipboardPasteFrom(text: string): void;
  }
}

/** Options for window.openbotDesktop.notify (see apps/desktop/src/preload/index.ts). */
interface OpenbotNotifyOptions {
  /** Your id for the notification (a message id); passed back on click. */
  tag?: string;
  /** Path in the web app to open on click, e.g. "/c/<channelId>"; passed back on click. */
  path?: string;
  silent?: boolean;
}

/** The small API the desktop app exposes to the web app. Missing in a normal browser. */
interface OpenbotDesktop {
  readonly platform: string;
  readonly version: string;
  readonly mode: "individual" | "enterprise" | null;
  notify(title: string, body: string, options?: OpenbotNotifyOptions): Promise<boolean>;
  setBadge(count: number): Promise<boolean>;
  checkForUpdates(): Promise<unknown>;
  onNotificationClick(callback: (data: { tag: string | null; path: string | null }) => void): () => void;
}

interface Window {
  openbotDesktop?: OpenbotDesktop;
}
