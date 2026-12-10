export function parseWebOptions(
  argv,
  defaults = {},
  { interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) } = {},
) {
  const args = [...argv];
  const takeFlag = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const takePort = (name, fallback) => {
    const i = args.indexOf(name);
    if (i < 0) return fallback;
    const value = Number(args[i + 1]);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(name + " requires a port from 1 to 65535");
    }
    args.splice(i, 2);
    return value;
  };
  const enabled = takeFlag("--web");
  const tailscale = takeFlag("--web-tailscale");
  const disabled = takeFlag("--no-web");
  const foreground = takeFlag("--web-foreground");
  if (disabled && (enabled || tailscale || foreground)) {
    throw new Error("--no-web cannot be combined with Web flags");
  }
  const explicitHttpsPort = args.includes("--web-https-port");
  const port = takePort("--web-port", defaults.port ?? 8787);
  const httpsPort = takePort("--web-https-port", defaults.httpsPort ?? 8443);
  const noninteractive = args.some(
    (arg) =>
      ["--analysis", "--mode", "--print", "-p", "--version", "--help", "-h"].includes(arg) ||
      arg.startsWith("--mode="),
  );
  const mode = disabled
    ? "off"
    : tailscale
      ? "tailscale"
      : enabled
        ? "local"
        : interactive && !noninteractive
          ? (defaults.mode ?? "off")
          : "off";
  return {
    enabled: mode !== "off",
    tailscale: mode === "tailscale",
    persistent: defaults.persistent === true && !foreground,
    autoHttpsPort: !explicitHttpsPort,
    port,
    httpsPort,
    args,
  };
}
