/**
 * SSH client for server-side inspection of the gateway host.
 *
 * Wraps ssh2 to provide a simple exec() interface plus
 * convenience methods for common inspections (DB queries,
 * config reads, container listing, log tailing).
 */

import { Client as SSHClient } from "ssh2";
import { readFileSync } from "fs";
import type { DockerContainer } from "./types.js";

const ORCHESTRATION_DB = "~/.openclaw/jobs/orchestration.db";
const GATEWAY_CONFIG = "~/.openclaw/openclaw.json";
const GATEWAY_SERVICE = "openclaw-gateway";
const PLUGIN_DIR = "~/.openclaw/extensions/team-orchestration";

export class GatewaySSH {
  private host: string;
  private port: number;
  private username: string;
  private privateKey: Buffer | undefined;
  private client: SSHClient | null = null;
  private connected = false;

  constructor(config: { host: string; username: string; port?: number; privateKeyPath?: string }) {
    this.host = config.host;
    this.port = config.port ?? 22;
    this.username = config.username;
    if (config.privateKeyPath) {
      try {
        this.privateKey = readFileSync(config.privateKeyPath);
      } catch {
        // Key file not found -- will try agent auth
      }
    }
  }

  /** Connect to the gateway host via SSH. */
  async connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const client = new SSHClient();
      this.client = client;

      const timeout = setTimeout(() => {
        reject(new Error(`SSH connection timed out: ${this.host}`));
        client.end();
      }, 15_000);

      client.on("ready", () => {
        clearTimeout(timeout);
        this.connected = true;
        resolve();
      });

      client.on("error", (err) => {
        clearTimeout(timeout);
        this.connected = false;
        reject(new Error(`SSH error: ${err.message}`));
      });

      client.on("close", () => {
        this.connected = false;
      });

      client.connect({
        host: this.host,
        port: this.port,
        username: this.username,
        privateKey: this.privateKey,
        agent: process.env.SSH_AUTH_SOCK,
      });
    });
  }

  /** Execute a shell command and return stdout. */
  async exec(command: string, timeoutMs = 30_000): Promise<string> {
    if (!this.client || !this.connected) {
      throw new Error("SSH not connected -- call connect() first");
    }

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`SSH command timed out: ${command.slice(0, 80)}`));
      }, timeoutMs);

      this.client!.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          reject(new Error(`SSH exec error: ${err.message}`));
          return;
        }

        let stdout = "";
        let stderr = "";

        stream.on("data", (data: Buffer) => {
          stdout += data.toString();
        });

        stream.stderr.on("data", (data: Buffer) => {
          stderr += data.toString();
        });

        stream.on("close", (code: number) => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`SSH command exited ${code}: ${stderr.trim() || stdout.trim()}`));
          } else {
            resolve(stdout);
          }
        });
      });
    });
  }

  /**
   * Query the orchestration SQLite database.
   * Returns parsed rows as objects.
   */
  async queryDb(sql: string): Promise<Record<string, unknown>[]> {
    // Use sqlite3 CLI with JSON output
    const escaped = sql.replace(/'/g, "'\\''");
    const raw = await this.exec(`sqlite3 -json ${ORCHESTRATION_DB} '${escaped}'`);
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "[]") return [];
    try {
      return JSON.parse(trimmed);
    } catch {
      // sqlite3 might not support -json on older versions; fall back to line mode
      const lines = trimmed.split("\n").filter(Boolean);
      return lines.map((line) => ({ raw: line }));
    }
  }

  /** Read and parse a JSON file from the server. */
  async readJsonFile(path: string): Promise<unknown> {
    const raw = await this.exec(`cat ${path}`);
    return JSON.parse(raw.trim());
  }

  /** Read the gateway configuration file. */
  async gatewayConfig(): Promise<Record<string, unknown>> {
    return (await this.readJsonFile(GATEWAY_CONFIG)) as Record<string, unknown>;
  }

  /** Read recent gateway logs. */
  async gatewayLogs(lines = 100): Promise<string> {
    return this.exec(`journalctl --user -u ${GATEWAY_SERVICE} --no-pager -n ${lines}`);
  }

  /** List Docker containers. */
  async listDockerContainers(): Promise<DockerContainer[]> {
    try {
      const raw = await this.exec('docker ps -a --format "{{json .}}"');
      const lines = raw.trim().split("\n").filter(Boolean);
      return lines.map((line) => {
        const obj = JSON.parse(line);
        return {
          id: obj.ID ?? obj.id ?? "",
          names: obj.Names ?? obj.names ?? "",
          image: obj.Image ?? obj.image ?? "",
          status: obj.Status ?? obj.status ?? "",
          state: obj.State ?? obj.state ?? "",
        };
      });
    } catch {
      return [];
    }
  }

  /** Restart the gateway service. */
  async restartGateway(): Promise<void> {
    await this.exec(`systemctl --user restart ${GATEWAY_SERVICE}`);
    // Brief pause for the service to start
    await new Promise((r) => setTimeout(r, 2000));
  }

  /** List plugin files on the server. */
  async pluginFiles(): Promise<string[]> {
    const raw = await this.exec(`find ${PLUGIN_DIR} -type f | sort`);
    return raw.trim().split("\n").filter(Boolean);
  }

  /** Check if the gateway service is running. */
  async isGatewayRunning(): Promise<boolean> {
    try {
      const status = await this.exec(`systemctl --user is-active ${GATEWAY_SERVICE}`);
      return status.trim() === "active";
    } catch {
      return false;
    }
  }

  /** Whether the SSH connection is active. */
  get isConnected(): boolean {
    return this.connected;
  }

  /** Close the SSH connection. */
  close(): void {
    this.connected = false;
    try {
      this.client?.end();
    } catch {
      // ignore
    }
    this.client = null;
  }
}
