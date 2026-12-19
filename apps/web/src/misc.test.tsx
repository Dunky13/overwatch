import { render, screen } from "@testing-library/react";
import { daemonConfig, installCommand } from "./pages/Settings.tsx";
import { keyExpiryState } from "./pages/Homelab.tsx";
import { JsonTree } from "./ui.tsx";

describe("enrolment snippets", () => {
  it("uses the installer script, never docker", () => {
    const cmd = installCommand("https://hub.example", "tok123", ["server", "pve"], true);
    expect(cmd).toContain("OVERWATCH_TOKEN='tok123'");
    expect(cmd).toContain(`OVERWATCH_ROLES='"server", "pve"'`);
    expect(cmd).toContain("sudo deploy/install-daemon.sh ./overwatchd --system");
    expect(cmd.toLowerCase()).not.toContain("docker");
    expect(daemonConfig("https://hub.example", ["pi"], true)).toContain("[executor]");
  });
});

describe("tailscale key expiry", () => {
  const base = {
    id: "1",
    name: "n",
    hostname: "n",
    os: "linux",
    addresses: [],
    online: true,
    lastSeen: null,
    authorized: true,
    keyExpiryDisabled: false,
    updateAvailable: false,
    tags: [],
  };
  const now = Date.parse("2026-12-14T00:00:00Z");
  it("flags keys expiring within 14 days", () => {
    expect(keyExpiryState({ ...base, keyExpiry: "2026-12-20T00:00:00Z" }, now).tone).toBe("warn");
    expect(keyExpiryState({ ...base, keyExpiry: "2027-03-01T00:00:00Z" }, now).tone).toBe("ok");
    expect(keyExpiryState({ ...base, keyExpiry: "2026-12-01T00:00:00Z" }, now).tone).toBe("bad");
    expect(keyExpiryState({ ...base, keyExpiry: null, keyExpiryDisabled: true }, now).text).toBe("No expiry");
  });
});

describe("JsonTree", () => {
  it("renders nested generic sections as readable key/values", () => {
    render(<JsonTree name="gpu" value={{ name: "M4", cores: 10, nested: { ok: true } }} />);
    expect(screen.getByText("gpu")).toBeInTheDocument();
    expect(screen.getByText("M4")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
  });
});
