import { expect, it } from "vitest";
import { interfacesOf } from "../src/integrations/opnsense/index.ts";

const row = (name: string, network: string, address: string, rx: number, tx: number) => ({
  name,
  network,
  address,
  "received-bytes": rx,
  "sent-bytes": tx,
});

it("lists every interface once, by its given name, with its totals and its own addresses", () => {
  const list = interfacesOf({
    statistics: {
      // Address rows may come before the row with the totals.
      "[LAN] (vtnet1) / 192.0.2.1": row("vtnet1", "192.0.2.0/24", "192.0.2.1", 80, 5),
      "[LAN] (vtnet1) / 00:00:5e:00:53:01": row("vtnet1", "<Link#2>", "00:00:5e:00:53:01", 1000, 2000),
      "[LAN] (vtnet1) / 2001:db8:1::1": row("vtnet1", "2001:db8:1::/64", "2001:db8:1::1", 9, 8),
      "[LAN] (vtnet1) / fe80::1%vtnet1": row("vtnet1", "fe80::%vtnet1/64", "fe80::1%vtnet1", 1, 1),
      "[Cameras] (vtnet1_vlan30) / 00:00:5e:00:53:01": row("vtnet1_vlan30", "<Link#8>", "00:00:5e:00:53:01", 7, 6),
      "[enc0] / enc0": row("enc0", "<Link#5>", "enc0", 0, 0),
    },
  });
  expect(list).toEqual([
    { name: "LAN", device: "vtnet1", addresses: ["192.0.2.1/24", "2001:db8:1::1/64"], rxBytes: 1000, txBytes: 2000 },
    { name: "Cameras", device: "vtnet1_vlan30", addresses: [], rxBytes: 7, txBytes: 6 },
    { name: "enc0", device: "enc0", addresses: [], rxBytes: 0, txBytes: 0 },
  ]);
});
