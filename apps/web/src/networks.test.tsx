import { render, screen, within } from "@testing-library/react";
import { Networks } from "./pages/Homelab.tsx";

const net = (name: string, device: string, ...addresses: string[]) => ({
  name,
  device,
  addresses,
  rxBytes: 1e9,
  txBytes: 2e9,
});

it("says what each network is and where it hangs, and folds away what carries none", () => {
  render(
    <Networks
      interfaces={[
        net("LAN", "vtnet1", "192.0.2.1/24"),
        net("Loopback", "lo0", "127.0.0.1/8"),
        net("Cameras", "vtnet1_vlan30", "198.51.100.1/24"),
        net("Lab", "igb7_vlan9", "203.0.113.1/24"),
        net("Home VPN", "wg1", "10.0.0.1/24"),
        net("Spare", "vtnet0"),
      ]}
    />,
  );
  expect(screen.getByRole("heading", { name: "Networks (4)" })).toBeInTheDocument();
  const row = (name: string) => within(screen.getByText(name).closest("li") ?? document.body);
  expect(row("Cameras").getByText(/VLAN 30 on LAN/)).toBeInTheDocument();
  expect(row("Cameras").getByText("198.51.100.1/24")).toBeInTheDocument();
  expect(row("Lab").getByText(/VLAN 9 on igb7/)).toBeInTheDocument();
  expect(row("Home VPN").getByText(/WireGuard tunnel/)).toBeInTheDocument();
  const fold = within(screen.getByText("Without a network of their own (2)").closest("details") ?? document.body);
  expect(fold.getAllByRole("listitem", { hidden: true })).toHaveLength(2);
});
