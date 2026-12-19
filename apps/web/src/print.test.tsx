import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PrintPage } from "./pages/Print.tsx";
import { DEFAULTS } from "./printSettings.ts";
import { ToastProvider } from "./toast.tsx";

const status = {
  configured: true,
  queue: "hp",
  printerOn: false,
  state: "printing",
  reasons: ["connecting-to-device", "offline-report"],
  jobs: [
    { id: 12, title: "report.pdf", sizeBytes: 123456, owner: "overwat", rank: "active", status: null, failed: false },
  ],
};

const created: string[] = [];
const revoked: string[] = [];
beforeEach(() => {
  Object.assign(URL, {
    createObjectURL: () => (created.push(`blob:${created.length}`), `blob:${created.length - 1}`),
    revokeObjectURL: (u: string) => revoked.push(u),
  });
  created.length = 0;
  revoked.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

const page = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <PrintPage />
      </ToastProvider>
    </QueryClientProvider>,
  );
const stubStatus = (body: unknown, code = 200) => {
  const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve(
      init?.method === "POST"
        ? new Response(JSON.stringify({ jobId: 1 }), { status: 201 })
        : new Response(JSON.stringify(body), { status: code }),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};
const posts = (m: ReturnType<typeof stubStatus>) => m.mock.calls.filter(([, init]) => init?.method === "POST");

describe("print page", () => {
  it("shows the printer off with a waiting job, and submits the file with the print headers", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === "POST"
          ? new Response(JSON.stringify({ jobId: 13 }), { status: 201 })
          : new Response(JSON.stringify(status), { status: 200 }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <PrintPage />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Off or unreachable: jobs wait and print once it's on/)).toBeInTheDocument();
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel report.pdf" })).toBeInTheDocument();

    const print = screen.getByRole("button", { name: "Print" });
    expect(print).toBeDisabled();
    const file = new File(["%PDF-1.7"], "my report.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText(/File/), file);
    await user.clear(screen.getByLabelText(/^Copies/));
    await user.type(screen.getByLabelText(/^Copies/), "2");
    await user.selectOptions(screen.getByLabelText("Orientation"), "landscape");
    await user.selectOptions(screen.getByLabelText("Color"), "monochrome");
    await user.selectOptions(screen.getByLabelText("Two-sided"), "two-sided-long-edge");
    expect(screen.getByRole("group", { name: "Print preview" })).toHaveStyle({
      aspectRatio: "297 / 210",
      filter: "grayscale(1)",
    });
    expect(screen.getByText(/2 copies print one after another/)).toBeInTheDocument();
    expect(screen.getByText(/Two-sided: pages print on both sides/)).toBeInTheDocument();
    await user.click(print);

    expect(await screen.findByText(/Sent my report.pdf/)).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post?.[0]).toBe("/api/print?copies=2&orientation=landscape&color=monochrome&sides=two-sided-long-edge");
    expect(post?.[1]?.body).toBe(file);
    expect(post?.[1]?.headers).toEqual({
      accept: "application/json",
      "content-type": "application/pdf",
      "x-print-title": "my%20report.pdf",
    });
  });

  it("explains PRINT_QUEUE when printing is not configured", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ configured: false, reason: "PRINT_QUEUE is unset." }))),
      ),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ToastProvider>
          <PrintPage />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/install-print\.sh/)).toBeInTheDocument();
  });

  it("infers the type from the extension when the browser gives none", async () => {
    const m = stubStatus(status);
    const user = userEvent.setup({ applyAccept: false });
    page();
    await user.upload(await screen.findByLabelText(/File/), new File(["x"], "scan.JPG", { type: "" }));
    expect(screen.getByRole("img", { name: "scan.JPG" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Print" }));
    await screen.findByText(/Sent scan.JPG/);
    expect(new Headers(posts(m)[0]?.[1]?.headers).get("content-type")).toBe("image/jpeg");
  });

  it("refuses unsupported and oversized files before uploading", async () => {
    const m = stubStatus(status);
    const user = userEvent.setup({ applyAccept: false });
    page();
    const input = await screen.findByLabelText(/File/);
    await user.upload(input, new File(["x"], "archive.zip", { type: "" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Unsupported file type: choose a PDF, JPEG, PNG or text file");
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    const big = new File(["x"], "big.pdf", { type: "application/pdf" });
    Object.defineProperty(big, "size", { value: 16 * 1024 * 1024 + 1 });
    await user.upload(input, big);
    expect(screen.getByRole("alert")).toHaveTextContent("File is larger than 16 MB");
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    expect(posts(m)).toHaveLength(0);
  });

  it("shows a text preview, an Open PDF fallback, and revokes object URLs", async () => {
    stubStatus(status);
    const user = userEvent.setup();
    page();
    const input = await screen.findByLabelText(/File/);
    await user.upload(input, new File(["hello text"], "a.txt", { type: "text/plain" }));
    expect(await screen.findByText("hello text")).toBeInTheDocument();
    await user.upload(input, new File(["%PDF-1.7"], "a.pdf", { type: "application/pdf" }));
    expect(screen.getByRole("link", { name: "Open PDF" })).toBeInTheDocument();
    await user.upload(input, new File(["x"], "b.png", { type: "image/png" }));
    expect(revoked).toEqual(["blob:0"]);
  });

  it("reports a 413 from the hub as too large", async () => {
    const m = stubStatus(status);
    m.mockImplementation((_u, init) =>
      Promise.resolve(
        init?.method === "POST"
          ? new Response(
              JSON.stringify({ statusCode: 413, error: "Payload Too Large", message: "Request body is too large" }),
              { status: 413 },
            )
          : new Response(JSON.stringify(status)),
      ),
    );
    const user = userEvent.setup();
    page();
    await user.upload(await screen.findByLabelText(/File/), new File(["x"], "a.pdf", { type: "application/pdf" }));
    await user.click(screen.getByRole("button", { name: "Print" }));
    expect(await screen.findByText("File is larger than 16 MB")).toBeInTheDocument();
  });

  it("flags a failed job without printing null, and validates copies", async () => {
    stubStatus({ ...status, jobs: [{ ...status.jobs[0], failed: true, status: null }] });
    const user = userEvent.setup();
    page();
    expect(await screen.findByText("Can't print this file. Cancel it.")).toBeInTheDocument();
    await user.clear(screen.getByLabelText(/^Copies/));
    await user.type(screen.getByLabelText(/^Copies/), "100");
    expect(screen.getByRole("alert")).toHaveTextContent("Copies must be a whole number from 1 to 99");
  });

  it("still shows the form when the status read fails", async () => {
    stubStatus({ statusCode: 502, error: "Bad Gateway", message: "lpstat failed" }, 502);
    page();
    expect(await screen.findByText(/lpstat failed/)).toBeInTheDocument();
    expect(screen.getByLabelText(/File/)).toBeInTheDocument();
  });
});

const options = [
  {
    key: "PageSize",
    label: "Media Size",
    default: "A4",
    choices: ["4x6", "4x6.Borderless", "A4", "A4.Borderless", "Letter", "EnvDL"],
  },
  { key: "InputSlot", label: "Media Source", default: "Main", choices: ["Main", "Photo", "Auto"] },
  {
    key: "MediaType",
    label: "Media Type",
    default: "Stationery",
    choices: ["Stationery", "PhotographicGlossy"],
  },
  { key: "cupsPrintQuality", label: "cupsPrintQuality", default: "Normal", choices: ["Draft", "Normal", "High"] },
  { key: "ColorModel", label: "Output Mode", default: "RGB", choices: ["RGB", "Gray"] },
  { key: "Duplex", label: "Duplex", default: "None", choices: ["None", "DuplexNoTumble"] },
  { key: "OutputBin", label: "OutputBin", default: "FaceUp", choices: ["FaceUp"] },
  { key: "Staple", label: "Stapling", default: "Off", choices: ["Off", "On"] },
];

const printerInfo = {
  model: "HP ENVY Photo 7800 series",
  firmware: "PALSUPPPXN003.2208A.00",
  state: "idle",
  stateReasons: [],
  powerSave: true,
  // LEDM alerts only: the hub drops the duplicate IPP alert descriptions when LEDM is available.
  alerts: [
    { source: "ledm", id: "trayEmpty", text: "Tray empty (Photo tray)", severity: "warning" },
    {
      source: "ledm",
      id: "cartridgeCounterfeitQuestion",
      text: "Cartridge authenticity unconfirmed (answer on the printer display)",
      severity: "warning",
    },
  ],
  markers: [
    {
      name: "tri-color ink",
      colors: ["#00FFFF", "#FF00FF", "#FFFF00"],
      level: 40,
      low: 1,
      high: 100,
      cartridge: "303XL",
      state: "used",
      refilled: false,
    },
    {
      name: "black ink",
      colors: ["#000000"],
      level: null,
      low: 1,
      high: 100,
      cartridge: "303",
      state: "refilledBlack",
      refilled: true,
    },
  ],
  trays: [
    { name: "Main tray", widthMm: 210, heightMm: 297, mediaType: "stationery", status: "ok" },
    { name: "Photo tray", widthMm: 100, heightMm: 150, mediaType: null, status: "empty" },
  ],
  mediaReady: ["iso_a4_210x297mm"],
  ppm: { mono: 15, color: 10 },
  uptimeSec: 2653,
  counters: {
    total: 1079,
    color: 730,
    mono: 0,
    simplexSheets: 756,
    duplexSheets: 141,
    jams: 1,
    mispicks: 13,
    scans: 214,
    flatbedScans: 204,
    adfScans: 10,
  },
  ewsUrl: "http://10.100.220.7/#hId-pgAirPrint",
  supplyUrl: "http://10.100.220.7/#hId-pgInkConsumables",
  lastSeen: "2026-12-14T18:16:12.000Z",
};

function stubRoutes(integrationStatus: "ok" | "error" = "error") {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const json = (b: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(b), { status }));
    if (init?.method === "POST") return json({ jobId: 1 }, 201);
    if (url.startsWith("/api/print/options")) return json({ options });
    // The paper printer only; the 3D printer panel asks /api/integrations/printer3d and gets no snapshot here.
    if (/^\/api\/integrations\/printer(\?|$)/.test(url))
      return json({
        status: {
          id: "printer",
          name: "Printer",
          status: integrationStatus,
          pollIntervalSec: 120,
          lastPollAt: "2026-12-14T18:20:00.000Z",
          lastError: integrationStatus === "error" ? "connect ETIMEDOUT" : null,
          reason: null,
        },
        snapshot: { id: "printer", data: printerInfo },
      });
    return json({ ...status, printerOn: integrationStatus === "ok", state: "idle", jobs: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("print settings from the printer", () => {
  it("groups settings into sections, hides duplicate PPD keys and shows Borderless only when offered", async () => {
    stubRoutes();
    const user = userEvent.setup();
    page();
    await screen.findByLabelText("Size");
    for (const legend of ["Basics", "Paper", "Quality & layout"]) expect(screen.getByText(legend)).toBeInTheDocument();
    expect(screen.getByText("Advanced")).toBeInTheDocument();
    // ColorModel, Duplex and OutputBin duplicate the IPP controls; only unknown keys appear in Advanced.
    expect(screen.queryByLabelText("Output Mode")).toBeNull();
    expect(screen.queryByLabelText("Duplex")).toBeNull();
    expect(screen.getByLabelText("Stapling")).toBeInTheDocument();
    expect(screen.queryByLabelText("Borderless")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Size"), "4x6");
    expect(screen.getByLabelText("Borderless")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Size"), "EnvDL");
    expect(screen.queryByLabelText("Borderless")).toBeNull();
    expect(screen.getByRole("option", { name: "10 × 15 cm (4 × 6 in)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Best" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Photo paper (glossy)" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Photo tray" })).toBeInTheDocument();
  });

  it("applies a preset, previews the page size, and submits the PPD options", async () => {
    const m = stubRoutes();
    const user = userEvent.setup();
    page();
    await screen.findByLabelText("Size");
    await user.upload(screen.getByLabelText(/File/), new File(["x"], "pic.png", { type: "image/png" }));
    await user.click(screen.getByRole("button", { name: "Photo 10×15" }));
    expect(screen.getByLabelText("Size")).toHaveValue("4x6");
    expect(screen.getByLabelText("Borderless")).toBeChecked();
    expect(screen.getByLabelText("Tray")).toHaveValue("Photo");
    expect(screen.getByLabelText("Quality")).toHaveValue("High");
    const box = screen.getByRole("group", { name: "Print preview" });
    expect(box).toHaveStyle({ aspectRatio: "101.6 / 152.4", padding: "0" });
    await user.click(screen.getByLabelText("Borderless"));
    expect(box).not.toHaveStyle({ padding: "0" });
    await user.click(screen.getByLabelText("Borderless"));
    await user.click(screen.getByRole("button", { name: "Print" }));
    await screen.findByText(/Sent pic.png/);
    const url = new URL(posts(m)[0]?.[0] ?? "", "http://x");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      copies: "1",
      orientation: "auto",
      color: "color",
      sides: "one-sided",
      printScaling: "fill",
      "ppd.PageSize": "4x6.Borderless",
      "ppd.InputSlot": "Photo",
      "ppd.MediaType": "PhotographicGlossy",
      "ppd.cupsPrintQuality": "High",
    });
  });

  it("sends the generic CUPS options and validates the page range", async () => {
    const m = stubRoutes();
    const user = userEvent.setup();
    page();
    await user.upload(await screen.findByLabelText(/File/), new File(["x"], "a.pdf", { type: "application/pdf" }));
    await user.type(screen.getByLabelText(/^Page range/), "1-");
    expect(screen.getByRole("alert")).toHaveTextContent("Use page numbers like 1-3,5");
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    await user.type(screen.getByLabelText(/^Page range/), "3,5");
    await user.selectOptions(screen.getByLabelText("Pages per sheet"), "4");
    await user.selectOptions(screen.getByLabelText("Odd/even pages"), "odd");
    await user.click(screen.getByLabelText("Reverse order"));
    await user.click(screen.getByRole("button", { name: "Print" }));
    await screen.findByText(/Sent a.pdf/);
    expect(Object.fromEntries(new URL(posts(m)[0]?.[0] ?? "", "http://x").searchParams)).toMatchObject({
      pageRanges: "1-3,5",
      numberUp: "4",
      pageSet: "odd",
      outputOrder: "reverse",
    });
  });

  it("restores the last-used settings and resets to defaults", async () => {
    stubRoutes();
    localStorage.setItem(
      "overwatch.print.settings",
      JSON.stringify({ ...DEFAULTS, copies: "7", color: "monochrome", quality: "Draft" }),
    );
    const user = userEvent.setup();
    page();
    await screen.findByLabelText("Quality");
    expect(screen.getByLabelText(/^Copies/)).toHaveValue(7);
    expect(screen.getByLabelText("Color")).toHaveValue("monochrome");
    expect(screen.getByLabelText("Quality")).toHaveValue("Draft");
    await user.selectOptions(screen.getByLabelText("Two-sided"), "two-sided-short-edge");
    expect(localStorage.getItem("overwatch.print.settings")).toContain("two-sided-short-edge");
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.getByLabelText(/^Copies/)).toHaveValue(1);
    expect(screen.getByLabelText("Color")).toHaveValue("auto");
    expect(localStorage.getItem("overwatch.print.settings")).toBeNull();
  });
});

describe("printer panel", () => {
  it("shows the last good reading while the printer is off, below the form", async () => {
    stubRoutes("error");
    page();
    expect(await screen.findByText(/last seen/)).toBeInTheDocument();
    // One status source: the off line from the probe, no second contradictory badge.
    expect(screen.getAllByText(/Off or unreachable/)).toHaveLength(1);
    expect(screen.queryByText(/Power save/)).toBeNull();
    const form = screen.getByRole("heading", { name: "Print a file" });
    const panel = screen.getByRole("heading", { name: "Printer" });
    expect(form.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Queue" }).compareDocumentPosition(panel)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByText("Tray empty (Photo tray)")).toBeInTheDocument();
    expect(screen.getByText("Cartridge authenticity unconfirmed (answer on the printer display)")).toBeInTheDocument();
    expect(screen.queryByText("Previously Used Genuine HP Cartridge Installed")).toBeNull();
    expect(screen.getByRole("meter", { name: "tri-color ink 40%" })).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByRole("img", { name: "black ink unknown (refilled)" })).toBeInTheDocument();
    expect(screen.getByText("303XL")).toBeInTheDocument();
    expect(screen.getByText("303")).toBeInTheDocument();
    const trays = within(screen.getByRole("list", { name: "Paper trays" }));
    expect(trays.getByText("A4, Plain paper")).toBeInTheDocument();
    expect(trays.getByText("Empty")).toBeInTheDocument();
    expect(trays.getByText("10 × 15 cm (4 × 6 in)")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Printer web page" })).toHaveAttribute(
      "href",
      "http://10.100.220.7/#hId-pgAirPrint",
    );
    expect(screen.getByRole("link", { name: "Ink & supplies" })).toBeInTheDocument();
    // counters and details live in a collapsed disclosure
    const details = screen.getByText("Counters & details").closest("details");
    expect(details).not.toHaveAttribute("open");
    const counters = within(screen.getByLabelText("Page counters"));
    expect(counters.getByText("1,079")).toBeInTheDocument();
    expect(counters.getByText("141")).toBeInTheDocument();
    expect(counters.queryByText("Black & white")).toBeNull();
    expect(screen.getByText(/firmware PALSUPPPXN003.2208A.00/)).toBeInTheDocument();
    expect(screen.getByText(/15 ppm black/)).toBeInTheDocument();
    expect(screen.getByText("Ink history").closest("details")).not.toHaveAttribute("open");
  });

  it("shows Power save when the printer answers and is asleep", async () => {
    stubRoutes("ok");
    page();
    expect(await screen.findByText("Printer on · Power save")).toBeInTheDocument();
    expect(screen.queryByText(/Off or unreachable/)).toBeNull();
    // the compact top line carries the worst alert once
    expect(screen.getAllByText("Tray empty (Photo tray)").length).toBe(2);
  });
});

describe("file-specific settings", () => {
  it("disables page options for images and does not send them", async () => {
    const m = stubRoutes();
    const user = userEvent.setup();
    page();
    await user.type(await screen.findByLabelText(/^Copies/), "{Backspace}2");
    await user.type(screen.getByLabelText(/^Page range/), "1-2");
    await user.selectOptions(screen.getByLabelText("Pages per sheet"), "4");
    expect(screen.getByLabelText("Pages per sheet")).toBeEnabled();
    await user.upload(screen.getByLabelText(/File/), new File(["x"], "pic.jpg", { type: "image/jpeg" }));
    expect(screen.getByLabelText("Pages per sheet")).toBeDisabled();
    expect(screen.getByLabelText("Odd/even pages")).toBeDisabled();
    expect(screen.getByLabelText(/^Page range/)).toBeDisabled();
    expect(screen.getByText("Page options apply to PDFs and text")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Print" }));
    await screen.findByText(/Sent pic.jpg/);
    const q = Object.fromEntries(new URL(posts(m)[0]?.[0] ?? "", "http://x").searchParams);
    expect(q).not.toHaveProperty("pageRanges");
    expect(q).not.toHaveProperty("numberUp");
    expect(q).not.toHaveProperty("pageSet");
    await user.upload(screen.getByLabelText(/File/), new File(["x"], "a.pdf", { type: "application/pdf" }));
    expect(screen.getByLabelText("Pages per sheet")).toBeEnabled();
    expect(screen.queryByText("Page options apply to PDFs and text")).toBeNull();
  });

  it("explains HEIC photos instead of a generic type error", async () => {
    const m = stubRoutes();
    const user = userEvent.setup({ applyAccept: false });
    page();
    const input = await screen.findByLabelText(/File/);
    const hint =
      "HEIC photos can't be printed directly: pick the photo from Photos (it's converted to JPEG) or export it as JPEG.";
    await user.upload(input, new File(["x"], "IMG_1.HEIC", { type: "" }));
    expect(screen.getByRole("alert")).toHaveTextContent(hint);
    await user.upload(input, new File(["x"], "photo", { type: "image/heif" }));
    expect(screen.getByRole("alert")).toHaveTextContent(hint);
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
    expect(posts(m)).toHaveLength(0);
  });

  it("rejects descending page ranges and page 0", async () => {
    stubRoutes();
    const user = userEvent.setup();
    page();
    await user.upload(await screen.findByLabelText(/File/), new File(["x"], "a.pdf", { type: "application/pdf" }));
    for (const bad of ["5-2", "0", "0-3"]) {
      await user.clear(screen.getByLabelText(/^Page range/));
      await user.type(screen.getByLabelText(/^Page range/), bad);
      expect(screen.getByRole("button", { name: "Print" }), bad).toBeDisabled();
    }
    await user.clear(screen.getByLabelText(/^Page range/));
    await user.type(screen.getByLabelText(/^Page range/), "2-5");
    expect(screen.getByRole("button", { name: "Print" })).toBeEnabled();
  });
});
