// Server-only macOS Chromium browser cookie auto-reader for OpenDesign Cloud.
// Never import this file from web.tsx or other browser-side modules.

import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CHROME_SALT = "saltysalt";
const CHROME_ITERATIONS = 1003;
const CHROME_KEY_LEN = 16;
const CHROME_IV = Buffer.alloc(16, 0x20);
const CHROME_EPOCH_OFFSET_US = 11_644_473_600_000n * 1_000n;

const OPEN_DESIGN_HOSTS = [
	".open-design.ai",
	"open-design.ai",
	".amr-api.open-design.ai",
	"amr-api.open-design.ai",
] as const;

export type LocalOpenDesignAuthResult =
	| { readonly ok: true; readonly cookieHeader: string; readonly source: string }
	| {
			readonly ok: false;
			readonly reason: "permission_denied" | "keychain_denied" | "not_found" | "unsupported";
			readonly message: string;
	  };

export type ChromiumBrowserSpec = {
	readonly label: string;
	readonly userDataDir: string;
	readonly keychainService: string;
	readonly keychainAccount: string;
};

export type ReadLocalOpenDesignAuthOptions = {
	readonly platform?: NodeJS.Platform;
	readonly homeDir?: string;
	readonly nowMs?: number;
	readonly browsers?: readonly ChromiumBrowserSpec[];
	readonly readKeychainPassword?: (service: string, account: string) => Promise<string | undefined>;
};

function defaultMacOsBrowsers(homeDir: string): readonly ChromiumBrowserSpec[] {
	const appSupport = path.join(homeDir, "Library", "Application Support");
	return [
		{
			label: "Google Chrome",
			userDataDir: path.join(appSupport, "Google", "Chrome"),
			keychainService: "Chrome Safe Storage",
			keychainAccount: "Chrome",
		},
		{
			label: "Arc",
			userDataDir: path.join(appSupport, "Arc", "User Data"),
			keychainService: "Arc Safe Storage",
			keychainAccount: "Arc",
		},
		{
			label: "Brave",
			userDataDir: path.join(appSupport, "BraveSoftware", "Brave-Browser"),
			keychainService: "Brave Safe Storage",
			keychainAccount: "Brave",
		},
		{
			label: "Microsoft Edge",
			userDataDir: path.join(appSupport, "Microsoft Edge"),
			keychainService: "Microsoft Edge Safe Storage",
			keychainAccount: "Microsoft Edge",
		},
	];
}

function hasForbiddenCookieChars(value: string): boolean {
	return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

/** Derives the 16-byte AES-128-CBC key from a macOS Chromium Safe Storage password. */
export function deriveChromeKey(password: string): Buffer {
	return pbkdf2Sync(password, CHROME_SALT, CHROME_ITERATIONS, CHROME_KEY_LEN, "sha1");
}

/** Decrypts a v10/v11 Chromium cookie value and strips the SHA-256(host_key) prefix on DB meta version >= 24. */
export function decryptChromeCookieValue(
	encryptedValue: Uint8Array,
	key: Buffer,
	hostKey: string,
	dbMetaVersion: number,
): string | undefined {
	if (encryptedValue.byteLength < 3) return undefined;
	const prefix = Buffer.from(encryptedValue.subarray(0, 3)).toString("ascii");
	if (prefix !== "v10" && prefix !== "v11") return undefined;

	let decrypted: Buffer;
	try {
		const decipher = createDecipheriv("aes-128-cbc", key, CHROME_IV);
		decrypted = Buffer.concat([decipher.update(encryptedValue.subarray(3)), decipher.final()]);
	} catch {
		return undefined;
	}

	if (dbMetaVersion >= 24 && decrypted.length >= 32) {
		const expectedHash = createHash("sha256").update(hostKey).digest();
		if (decrypted.subarray(0, 32).equals(expectedHash)) {
			decrypted = decrypted.subarray(32);
		}
	}

	const text = decrypted.toString("utf8");
	if (!text || hasForbiddenCookieChars(text)) return undefined;
	return text;
}

function isPermissionError(error: unknown): boolean {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return code === "EPERM" || code === "EACCES";
	}
	return false;
}

async function defaultReadKeychainPassword(service: string, account: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync(
			"security",
			["find-generic-password", "-w", "-s", service, "-a", account],
			{ timeout: 10_000, encoding: "utf8" },
		);
		const trimmed = stdout.replace(/[\r\n]+$/, "");
		return trimmed.length > 0 ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

function listProfileDirs(userDataDir: string): { readonly profiles: string[]; readonly permissionDenied: boolean } {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(userDataDir, { withFileTypes: true });
	} catch (error) {
		return { profiles: [], permissionDenied: isPermissionError(error) };
	}

	const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
	const ordered: string[] = [];
	if (dirs.includes("Default")) ordered.push("Default");
	const extra = dirs
		.filter((name) => /^Profile\s+/i.test(name))
		.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	for (const name of extra) ordered.push(name);
	return { profiles: ordered, permissionDenied: false };
}

function findCookieDbPath(profileDir: string): { readonly dbPath?: string; readonly permissionDenied: boolean } {
	const candidates = [path.join(profileDir, "Network", "Cookies"), path.join(profileDir, "Cookies")];
	let permissionDenied = false;
	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate).isFile()) {
				return { dbPath: candidate, permissionDenied: false };
			}
		} catch (error) {
			if (isPermissionError(error)) permissionDenied = true;
		}
	}
	return { permissionDenied };
}

function copyCookieDbToTemp(dbPath: string): string {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roam-od-cookies-"));
	fs.chmodSync(tmpDir, 0o700);
	const destDb = path.join(tmpDir, "Cookies");
	fs.copyFileSync(dbPath, destDb);
	for (const suffix of ["-wal", "-shm"]) {
		const sidecar = `${dbPath}${suffix}`;
		try {
			if (fs.statSync(sidecar).isFile()) {
				fs.copyFileSync(sidecar, `${destDb}${suffix}`);
			}
		} catch {
			// Sidecar absent or unreadable; main DB copy is sufficient
		}
	}
	return tmpDir;
}

function hostPriority(hostKey: string): number {
	const lower = hostKey.toLowerCase();
	if (lower === "amr-api.open-design.ai" || lower === ".amr-api.open-design.ai") return 2;
	return 1;
}

function isValidCookieName(name: string): boolean {
	return name.length > 0 && !hasForbiddenCookieChars(name) && !/[;=\s]/.test(name);
}

type RawCookieRow = {
	readonly host_key?: unknown;
	readonly name?: unknown;
	readonly value?: unknown;
	readonly encrypted_value?: unknown;
	readonly expires_utc?: unknown;
	readonly last_access_utc?: unknown;
};

/**
 * Automatically reads and decrypts `open-design.ai` session cookies from local macOS Chromium browsers
 * (Google Chrome, Arc, Brave, Microsoft Edge) when no explicit Secret is configured.
 */
export async function readLocalOpenDesignAuth(
	options?: ReadLocalOpenDesignAuthOptions,
): Promise<LocalOpenDesignAuthResult> {
	const platform = options?.platform ?? process.platform;
	if (platform !== "darwin") {
		return {
			ok: false,
			reason: "unsupported",
			message: "Automatic browser cookie reading is only supported on macOS — paste Cookie in Settings",
		};
	}

	const homeDir = options?.homeDir ?? os.homedir();
	const nowMs = options?.nowMs ?? Date.now();
	const nowChromeUs = BigInt(Math.floor(nowMs)) * 1_000n + CHROME_EPOCH_OFFSET_US;
	const browsers = options?.browsers ?? defaultMacOsBrowsers(homeDir);
	const readKeychain = options?.readKeychainPassword ?? defaultReadKeychainPassword;

	let sawPermissionDenied = false;
	let sawKeychainDenied = false;

	for (const browser of browsers) {
		const { profiles, permissionDenied } = listProfileDirs(browser.userDataDir);
		if (permissionDenied) {
			sawPermissionDenied = true;
			continue;
		}
		if (profiles.length === 0) continue;

		let cachedKey: Buffer | null | undefined;
		const getDerivedKey = async (): Promise<Buffer | null> => {
			if (cachedKey !== undefined) return cachedKey;
			const password = await readKeychain(browser.keychainService, browser.keychainAccount);
			if (!password) {
				cachedKey = null;
				sawKeychainDenied = true;
				return null;
			}
			cachedKey = deriveChromeKey(password);
			return cachedKey;
		};

		for (const profileName of profiles) {
			const profileDir = path.join(browser.userDataDir, profileName);
			const foundDb = findCookieDbPath(profileDir);
			if (foundDb.permissionDenied) {
				sawPermissionDenied = true;
				continue;
			}
			if (!foundDb.dbPath) continue;

			let tmpDir: string | undefined;
			let db: DatabaseSync | undefined;
			let dbMetaVersion = 0;
			let rows: RawCookieRow[] = [];
			try {
				tmpDir = copyCookieDbToTemp(foundDb.dbPath);
				db = new DatabaseSync(path.join(tmpDir, "Cookies"), { readOnly: true, readBigInts: true });
				const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
					| { readonly value?: unknown }
					| undefined;
				if (metaRow?.value !== undefined && metaRow.value !== null) {
					const parsedVer = Number(metaRow.value);
					if (Number.isFinite(parsedVer)) dbMetaVersion = parsedVer;
				}
				rows = db
					.prepare(
						`SELECT host_key, name, value, encrypted_value, expires_utc, last_access_utc FROM cookies WHERE host_key IN (${OPEN_DESIGN_HOSTS.map(() => "?").join(", ")}) ORDER BY last_access_utc DESC`,
					)
					.all(...OPEN_DESIGN_HOSTS) as RawCookieRow[];
			} catch (error) {
				if (isPermissionError(error)) sawPermissionDenied = true;
				continue;
			} finally {
				try {
					db?.close();
				} catch {
					// Ignore close errors
				}
				if (tmpDir) {
					fs.rmSync(tmpDir, { recursive: true, force: true });
				}
			}

			const activeRows = rows.filter((row) => {
				const rawExp = row.expires_utc;
				const exp =
					typeof rawExp === "bigint"
						? rawExp
						: typeof rawExp === "number" && Number.isFinite(rawExp)
							? BigInt(Math.trunc(rawExp))
							: 0n;
				return exp <= 0n || exp >= nowChromeUs;
			});
			if (activeRows.length === 0) continue;

			const deduped = new Map<string, { readonly value: string; readonly priority: number }>();
			for (const row of activeRows) {
				const hostKey = typeof row.host_key === "string" ? row.host_key : "";
				const name = typeof row.name === "string" ? row.name : "";
				if (!hostKey || !isValidCookieName(name)) continue;

				let cookieVal: string | undefined;
				if (typeof row.value === "string" && row.value.length > 0 && !hasForbiddenCookieChars(row.value)) {
					cookieVal = row.value;
				} else if (row.encrypted_value instanceof Uint8Array && row.encrypted_value.byteLength > 0) {
					const key = await getDerivedKey();
					if (!key) break;
					cookieVal = decryptChromeCookieValue(row.encrypted_value, key, hostKey, dbMetaVersion);
				}
				if (!cookieVal) continue;

				const priority = hostPriority(hostKey);
				const existing = deduped.get(name);
				if (!existing || priority > existing.priority) {
					deduped.set(name, { value: cookieVal, priority });
				}
			}

			if (deduped.size > 0) {
				const cookieHeader = Array.from(deduped.entries())
					.map(([k, entry]) => `${k}=${entry.value}`)
					.join("; ");
				return {
					ok: true,
					cookieHeader,
					source: `${browser.label} (${profileName})`,
				};
			}
		}
	}

	if (sawKeychainDenied) {
		return {
			ok: false,
			reason: "keychain_denied",
			message: "Chrome Safe Storage keychain access denied — allow Keychain access or paste Cookie in Settings",
		};
	}
	if (sawPermissionDenied) {
		return {
			ok: false,
			reason: "permission_denied",
			message:
				"Cannot auto-read Chrome cookies (macOS Full Disk Access required for Pi) — grant Full Disk Access in System Settings or paste Cookie in Settings",
		};
	}
	return {
		ok: false,
		reason: "not_found",
		message:
			"No open-design.ai session cookie found in Chrome — sign in at open-design.ai/cloud or paste Cookie in Settings",
	};
}
