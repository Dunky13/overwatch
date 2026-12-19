import {
  applyPreset,
  DEFAULTS,
  loadSettings,
  PRESETS,
  sanitize,
  saveSettings,
  sizeFromMm,
  toQuery,
} from "./printSettings.ts";

// Real choices of the HP ENVY Photo 7800 queue (apps/hub/test/fixtures/printer/lpoptions.txt).
const options = [
  {
    key: "PageSize",
    label: "Media Size",
    default: "A4",
    choices: ["4x6", "4x6.Borderless", "A4", "A4.Borderless", "Letter"],
  },
  { key: "InputSlot", label: "Media Source", default: "Main", choices: ["Main", "Photo", "Auto"] },
  {
    key: "MediaType",
    label: "Media Type",
    default: "Stationery",
    choices: ["Stationery", "PhotographicGlossy"],
  },
  { key: "cupsPrintQuality", label: "cupsPrintQuality", default: "Normal", choices: ["Draft", "Normal", "High"] },
];

afterEach(() => localStorage.clear());

describe("print settings", () => {
  it("sends only non-default values", () => {
    expect(toQuery(DEFAULTS).toString()).toBe("copies=1&orientation=auto&color=auto&sides=one-sided");
    const q = toQuery({
      ...DEFAULTS,
      copies: "3",
      size: "4x6",
      borderless: true,
      quality: "High",
      reverse: true,
      numberUp: "4",
      pageSet: "odd",
      pageRanges: "1-3,5",
      scaling: "fill",
      advanced: { Foo: "Bar" },
    });
    expect(Object.fromEntries(q)).toMatchObject({
      copies: "3",
      "ppd.PageSize": "4x6.Borderless",
      "ppd.cupsPrintQuality": "High",
      outputOrder: "reverse",
      numberUp: "4",
      pageSet: "odd",
      pageRanges: "1-3,5",
      printScaling: "fill",
      "ppd.Foo": "Bar",
    });
  });

  it("applies presets only where the printer offers the choice", () => {
    const photo = PRESETS.find((p) => p.name === "Photo 10×15");
    expect(photo && applyPreset(DEFAULTS, photo, options)).toMatchObject({
      size: "4x6",
      borderless: true,
      media: "PhotographicGlossy",
      slot: "Photo",
      quality: "High",
      color: "color",
      scaling: "fill",
    });
    // A printer without a photo tray or borderless sizes: those parts stay at the printer default.
    const plain = [
      { ...options[0]!, choices: ["A4"] },
      { ...options[1]!, choices: ["Main"] },
    ];
    expect(photo && applyPreset(DEFAULTS, photo, plain)).toMatchObject({ size: "", borderless: false, slot: "" });
    const draft = PRESETS.find((p) => p.name === "Draft B&W");
    expect(draft && applyPreset({ ...DEFAULTS, copies: "5" }, draft, options)).toMatchObject({
      copies: "5",
      quality: "Draft",
      color: "monochrome",
      sides: "two-sided-long-edge",
    });
  });

  it("drops choices the printer no longer offers", () => {
    const s = sanitize({ ...DEFAULTS, size: "Tabloid", slot: "Photo", media: "Nope", advanced: { X: "1" } }, options);
    expect(s).toMatchObject({ size: "", slot: "Photo", media: "", advanced: {} });
    expect(sanitize({ ...DEFAULTS, size: "A4", borderless: true }, options).borderless).toBe(true);
    expect(sanitize({ ...DEFAULTS, size: "Letter", borderless: true }, options).borderless).toBe(false);
  });

  it("restores valid saved settings and discards invalid ones", () => {
    saveSettings({ ...DEFAULTS, copies: "4", color: "monochrome" });
    expect(loadSettings()).toMatchObject({ copies: "4", color: "monochrome" });
    localStorage.setItem("overwatch.print.settings", JSON.stringify({ ...DEFAULTS, color: "purple" }));
    expect(loadSettings()).toEqual(DEFAULTS);
    expect(localStorage.getItem("overwatch.print.settings")).toBeNull();
  });

  it("does not send page selection or pages per sheet for images", () => {
    const s = { ...DEFAULTS, pageRanges: "1-2", numberUp: "4" as const, pageSet: "odd" as const, copies: "2" };
    expect(Object.keys(Object.fromEntries(toQuery(s, true)))).toEqual(["copies", "orientation", "color", "sides"]);
    expect(toQuery(s, false).get("numberUp")).toBe("4");
  });

  it("names paper sizes reported in mm", () => {
    expect(sizeFromMm(210, 297)).toBe("A4");
    expect(sizeFromMm(100, 150)).toMatch(/^10 × 15 cm|^100 × 150 mm/);
    expect(sizeFromMm(300, 400)).toBe("300 × 400 mm");
  });
});
