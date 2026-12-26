import { AREAS, locate } from "./nav.ts";
import { match, type Hit } from "./search.tsx";

describe("locate", () => {
  const at = (address: string) => {
    const l = locate(address);
    return l ? `${l.area.label} > ${l.page.label}` : null;
  };
  it("finds the page an address belongs to", () => {
    expect(at("/")).toBe("Home > Home");
    expect(at("/homelab")).toBe("Homelab > Containers");
    // Once a page of its own, now a filter: alerts and bookmarks still open it.
    expect(at("/homelab#backups")).toBe("Homelab > Containers");
    expect(at("/homelab#security")).toBe("Homelab > Security");
    expect(at("/homelab/guests/614")).toBe("Homelab > Containers");
    expect(at("/homelab#wake")).toBe("Machines > Machines");
    expect(at("/storage?disk=x")).toBe("Machines > Machines");
    expect(at("/hosts/abc?tab=x#disks")).toBe("Machines > Machines");
    expect(at("/dev")).toBe("Code > Agents");
    expect(at("/dev#threads")).toBe("Code > Agents");
    expect(at("/projects?filter=dirty")).toBe("Code > Projects");
    expect(at("/homelabs")).toBeNull();
  });
  it("gives every page one address", () => {
    const all = AREAS.flatMap((a) => a.pages.map((p) => p.to));
    expect(new Set(all).size).toBe(all.length);
    for (const to of all) expect(locate(to)?.page.to).toBe(to);
    for (const p of AREAS.flatMap((a) => a.pages)) for (const f of p.filters ?? []) expect(locate(f.to)?.page).toBe(p);
  });
});

describe("search", () => {
  const hit = (label: string, words = ""): Hit => ({ key: label, label, sub: "", words, icon: "chip", to: "/" });
  it("puts names that start with the query first and needs every word", () => {
    const hits = [hit("Charts", "git"), hit("my git mirror"), hit("git"), hit("recipes", "10.100.6.51")];
    expect(match(hits, "GIT").map((h) => h.label)).toEqual(["git", "my git mirror", "Charts"]);
    expect(match(hits, "git mirror").map((h) => h.label)).toEqual(["my git mirror"]);
    expect(match(hits, "6.51").map((h) => h.label)).toEqual(["recipes"]);
    expect(match(hits, "nothing")).toEqual([]);
  });
});
