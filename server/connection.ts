import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { formatErrorMessage } from "../shared/error-kind";
import { getPaseoHome, withStandardPath } from "./storage";

const execFileAsync = promisify(execFile);

export interface PaseoLease {
  readonly paseo: PaseoApi;
  release(): void;
}

export type FallbackConnector = () => Promise<{
  api: PaseoApi;
  close: () => Promise<void>;
}>;

async function defaultConnectFallback(): Promise<{
  api: PaseoApi;
  close: () => Promise<void>;
}> {
  const home = getPaseoHome();
  const { stdout } = await execFileAsync(
    "paseo",
    ["daemon", "status", "--json", "--home", home],
    {
      timeout: 15_000,
      maxBuffer: 256 * 1024,
      env: withStandardPath(),
    },
  );
  const status = JSON.parse(stdout) as { listen?: string; connectedDaemon?: string };
  if (!status.listen || status.connectedDaemon !== "reachable") {
    throw new Error("Local Paseo daemon is not reachable.");
  }

  const client = createHostClient(status.listen, {
    clientId: "paseo-automations-scheduler",
    connectTimeoutMs: 10_000,
    reconnect: { enabled: true },
    capabilities: { workspace_archive_warnings: true },
  });
  const api = createPaseoApi(client);
  const close = async () => {
    await api.dispose().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect();
  } catch (error) {
    await close();
    throw error;
  }
  return { api, close };
}

/**
 * Maintains a PaseoApi handle for unattended scheduled Agent jobs.
 * On Paseo 0.23+, prefers the long-lived `server.paseo` service account; on older
 * daemons without `server.paseo`, falls back to attaching the legacy plugin IPC
 * handle or opening a lightweight local SDK connection via `paseo daemon status --json`.
 * Any in-flight runs that leased the fallback connection hold a refcount so attaching
 * the plugin PaseoApi defers closing the fallback client until those runs complete.
 */
export class DaemonConnectionManager {
  private readonly fallbackConnector: FallbackConnector;
  private pluginApi: PaseoApi | null = null;
  private fallbackApi: PaseoApi | null = null;
  private closeFallback: (() => Promise<void>) | null = null;
  private fallbackInFlight = 0;
  private pendingFallbackRelease = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private connecting: Promise<void> | null = null;
  private stopped = false;
  public bootstrapError: string | null = null;

  constructor(options?: { fallbackConnector?: FallbackConnector }) {
    this.fallbackConnector = options?.fallbackConnector ?? defaultConnectFallback;
  }

  get paseo(): PaseoApi | null {
    return this.pluginApi ?? this.fallbackApi;
  }

  get connected(): boolean {
    return this.paseo !== null;
  }

  attach(api: PaseoApi): void {
    if (this.stopped) return;
    this.pluginApi = api;
    this.bootstrapError = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.fallbackApi || this.closeFallback) {
      void this.releaseFallback();
    }
  }

  acquirePaseo(): PaseoLease {
    if (this.pluginApi) {
      return {
        paseo: this.pluginApi,
        release() {},
      };
    }
    if (this.fallbackApi) {
      const leasedApi = this.fallbackApi;
      this.fallbackInFlight += 1;
      let released = false;
      return {
        paseo: leasedApi,
        release: () => {
          if (released) return;
          released = true;
          this.fallbackInFlight = Math.max(0, this.fallbackInFlight - 1);
          if (
            this.fallbackInFlight === 0 &&
            (this.pendingFallbackRelease || this.pluginApi || this.stopped)
          ) {
            void this.releaseFallback();
          }
        },
      };
    }
    throw new Error(
      this.bootstrapError ??
        "Paseo daemon SDK connection is not ready yet. Try again shortly.",
    );
  }

  start(): void {
    if (this.stopped || this.pluginApi || this.fallbackApi || this.timer || this.connecting) {
      return;
    }
    this.scheduleConnect(1000);
  }

  connectNow(): Promise<void> {
    if (this.stopped || this.pluginApi || this.fallbackApi) {
      return Promise.resolve();
    }
    if (this.connecting) return this.connecting;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const attempt = this.connectFallback().finally(() => {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
    });
    this.connecting = attempt;
    return attempt;
  }

  private scheduleConnect(delayMs: number): void {
    if (this.stopped || this.pluginApi || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connectNow();
    }, delayMs);
    this.timer.unref?.();
  }

  private async releaseFallback(force = false): Promise<void> {
    if (!force && this.fallbackInFlight > 0) {
      this.pendingFallbackRelease = true;
      return;
    }
    this.pendingFallbackRelease = false;
    const closer = this.closeFallback;
    this.closeFallback = null;
    this.fallbackApi = null;
    if (closer) {
      await closer().catch(() => {});
    }
  }

  private async connectFallback(): Promise<void> {
    if (this.stopped || this.pluginApi) return;
    try {
      const { api, close } = await this.fallbackConnector();
      if (this.stopped || this.pluginApi) {
        await close().catch(() => {});
        return;
      }
      this.closeFallback = close;
      this.fallbackApi = api;
      this.pendingFallbackRelease = false;
      this.bootstrapError = null;
    } catch (error) {
      if (this.stopped || this.pluginApi) return;
      this.bootstrapError = formatErrorMessage(error);
      this.scheduleConnect(30_000);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pluginApi = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.releaseFallback(true);
    await this.connecting?.catch(() => {});
  }
}
