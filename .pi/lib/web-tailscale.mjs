import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const runFile = promisify(execFile);
export async function inspectWebTailnet({ httpsPort = 8443, localPort, chooseAvailable = false, run = runFile } = {}) {
	const { stdout } = await run("tailscale", ["status", "--json"], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
	const state = JSON.parse(stdout);
	if (state.BackendState !== "Running") throw new Error("Tailscale is not connected. Connect the existing account in the Tailscale app first.");
	const hostname = String(state.Self?.DNSName ?? "").replace(/\.$/, "");
	if (!/^[a-zA-Z0-9.-]+\.ts\.net$/.test(hostname)) throw new Error("The current Tailscale device has no usable HTTPS hostname");
	const login = state.User?.[state.Self?.UserID]?.LoginName;
	if (!login) throw new Error("The current Tailscale user identity could not be resolved");
	if (!state.CertDomains?.includes(hostname)) throw new Error("HTTPS is not enabled for this device. Enable it in the existing tailnet before using --web-tailscale.");
	const readRoutes = async () => {
		const { stdout } = await run("tailscale", ["serve", "status", "--json"], { timeout: 10_000 });
		return JSON.parse(stdout);
	};
	let config = await readRoutes();
	// Serve removes foreground routes asynchronously when its client disconnects.
	// Wait only for the previous loopback target. Never remove or adopt a route.
	const endpoint = hostname + ":" + httpsPort;
	const target = "http://127.0.0.1:" + localPort;
	const retiring = () => localPort > 0 && Object.values(config.Foreground ?? {}).some(
		(entry) => entry.Web?.[endpoint]?.Handlers?.["/"]?.Proxy === target,
	);
	for (const delay of [100, 200, 400, 800]) {
		if (!retiring()) break;
		await sleep(delay);
		config = await readRoutes();
	}
	const endpoints = [config, ...Object.values(config.Foreground ?? {})];
	const occupied = (port) => endpoints.some((entry) => entry.TCP?.[String(port)] || entry.Web?.[hostname + ":" + port] || entry.AllowFunnel?.[hostname + ":" + port]);
	if (chooseAvailable) while (httpsPort <= 65535 && occupied(httpsPort)) httpsPort++;
	if (httpsPort > 65535 || occupied(httpsPort)) {
		throw new Error("Tailscale port " + httpsPort + " already has a Serve/Funnel configuration. Check 'tailscale serve status' or use 'pi web start --tailscale --https-port <port>'. Existing routes were not changed.");
	}
	const selfIPs = state.Self?.TailscaleIPs ?? state.TailscaleIPs ?? [];
	return { origin: "https://" + hostname + (httpsPort === 443 ? "" : ":" + httpsPort), login, httpsPort, selfIPs };
}

// Foreground Serve owns only this new endpoint and removes it on termination.
// Never run login/up, switch accounts, reset Serve, or enable Funnel.
export function startWebTailnet({ httpsPort, localPort, spawnProcess = spawn, onError = () => {} }) {
	// A forced Hub exit cannot run shutdown(). On Linux let the kernel terminate
	// just this foreground Serve child, even when the Hub receives SIGKILL.
	const guard = process.platform === "linux" && existsSync("/usr/bin/setpriv");
	const args = ["serve", "--https=" + httpsPort, "http://127.0.0.1:" + localPort];
	const child = spawnProcess(guard ? "/usr/bin/setpriv" : "tailscale",
		guard ? ["--pdeathsig", "TERM", "--", "tailscale", ...args] : args,
		{ stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	let stopping = false;
	let readyResolve, readyReject;
	const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
	const killChild = () => {
		if (!child.pid || child.exitCode !== null || child.signalCode) return;
		try { child.kill("SIGTERM"); } catch {}
		const hardKill = setTimeout(() => {
			if (child.exitCode === null && !child.signalCode) {
				try { child.kill("SIGKILL"); } catch {}
			}
		}, 3000);
		hardKill.unref?.();
	};
	const timer = setTimeout(() => {
		stopping = true;
		killChild();
		readyReject(new Error("Tailscale Serve did not become ready within 15 seconds"));
	}, 15_000);
	ready.finally(() => clearTimeout(timer)).catch(() => {});
	child.stdout.on("data", (data) => { output = (output + data).slice(-4000); });
	child.stderr.on("data", (data) => { output = (output + data).slice(-4000); });
	const inspectOutput = () => { if (/https:\/\/[^\s]+/.test(output) && /available|ctrl\+c/i.test(output)) readyResolve(); };
	child.stdout.on("data", inspectOutput); child.stderr.on("data", inspectOutput);
	child.on("error", (error) => { readyReject(error); if (!stopping) onError(error); });
	child.on("exit", (code, signal) => {
		const reason = signal ? ` (${signal})` : "";
		const error = new Error("Tailscale Serve exited" + reason + ": " + output.trim());
		readyReject(error);
		if (!stopping && (code || signal)) onError(error);
	});
	return { ready, async stop() {
		stopping = true;
		if (!child.pid || child.exitCode !== null || child.signalCode) return;
		await new Promise((resolve) => {
			let settled = false;
			let hardTimer = null;
			let graceTimer = null;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (hardTimer) clearTimeout(hardTimer);
				if (graceTimer) clearTimeout(graceTimer);
				resolve();
			};
			child.once("exit", finish);
			hardTimer = setTimeout(() => {
				if (child.exitCode === null && !child.signalCode) {
					try { child.kill("SIGKILL"); } catch {}
				}
				graceTimer = setTimeout(finish, 500);
				graceTimer.unref?.();
			}, 3000);
			hardTimer.unref?.();
			try { child.kill("SIGTERM"); } catch { finish(); }
		});
	} };
}
