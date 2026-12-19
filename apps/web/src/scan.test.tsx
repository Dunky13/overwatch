import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ScanPage } from "./pages/Scan.tsx";
import { ToastProvider } from "./toast.tsx";

const caps = (maxHeight: number, resolutions: number[], minPage = [8, 8]) => ({
  colorModes: ["RGB24", "Grayscale8", "BlackAndWhite1"],
  resolutions,
  formats: ["application/pdf", "image/jpeg"],
  intents: ["Document", "Photo", "TextAndGraphic"],
  maxWidth: 2550,
  maxHeight,
  minPageWidth: minPage[0],
  minPageHeight: minPage[1],
});
const info = (over: Record<string, unknown> = {}) => ({
  configured: true,
  reachable: true,
  state: "Idle",
  adfState: "ScannerAdfEmpty",
  scanning: false,
  capabilities: { platen: caps(3508, [75, 300, 600, 1200]), adf: caps(4200, [75, 200, 300, 600], [1748, 2480]) },
  ...over,
});
const file = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "scan-20261214-101500.pdf",
  mime: "application/pdf",
  bytes: 8192,
  pages: 1,
  summary: "Glass, Grayscale, 300 dpi, A4",
  createdAt: "2026-12-14T10:15:00.000Z",
};

function stub(status: unknown, scans: unknown[] = [file]) {
  const m = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url === "/api/scan" && method === "POST")
      return Promise.resolve(new Response(JSON.stringify({ scans: [file] }), { status: 201 }));
    if (url.startsWith("/api/scans/") && method === "DELETE") return Promise.resolve(new Response("", { status: 204 }));
    if (url === "/api/scans") return Promise.resolve(new Response(JSON.stringify({ scans })));
    return Promise.resolve(new Response(JSON.stringify(status)));
  });
  vi.stubGlobal("fetch", m);
  return m;
}
const page = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ScanPage />
      </ToastProvider>
    </QueryClientProvider>,
  );
const sent = (m: ReturnType<typeof stub>, method: string) => m.mock.calls.filter(([, init]) => init?.method === method);

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(navigator, { share: undefined, canShare: undefined });
});

describe("scan page", () => {
  it("builds the form from the capabilities and disables the feeder while it is empty", async () => {
    stub(info());
    page();
    expect(await screen.findByText("Scanner ready")).toBeInTheDocument();
    expect(screen.getByText("Feeder empty")).toBeInTheDocument();
    const res = screen.getByLabelText("Resolution");
    expect([...res.querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "75 dpi",
      "300 dpi",
      "600 dpi",
      "1200 dpi",
    ]);
    expect(screen.getByRole("option", { name: "Document feeder" })).toBeDisabled();
    expect(screen.getByText(/needs paper loaded/)).toBeInTheDocument();
  });

  it("offers the feeder's own resolutions when paper is loaded", async () => {
    stub(info({ adfState: "ScannerAdfLoaded" }));
    const user = userEvent.setup();
    page();
    expect(await screen.findByText("Paper loaded")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Source"), "Adf");
    expect([...screen.getByLabelText("Resolution").querySelectorAll("option")].map((o) => o.textContent)).toEqual([
      "75 dpi",
      "200 dpi",
      "300 dpi",
      "600 dpi",
    ]);
  });

  it("posts the chosen settings, remembers them, and previews the result", async () => {
    const m = stub(info());
    const user = userEvent.setup();
    page();
    await user.click(await screen.findByRole("button", { name: "Photo" }));
    await user.selectOptions(screen.getByLabelText("Size"), "a5");
    await user.click(screen.getByRole("button", { name: "Scan" }));
    await screen.findByText(/Scanned scan-20261214-101500.pdf/);
    expect(JSON.parse(String(sent(m, "POST")[0]?.[1]?.body))).toEqual({
      source: "Platen",
      colorMode: "RGB24",
      resolution: 600,
      format: "image/jpeg",
      intent: "Photo",
      region: "a5",
    });
    expect(JSON.parse(localStorage.getItem("overwatch.scan.settings") ?? "")).toMatchObject({ region: "a5" });
    expect(screen.getByLabelText("scan-20261214-101500.pdf", { selector: "object" })).toBeInTheDocument();
    // The PDF object can render blank, so a visible Open link always sits beside it.
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", `/api/scans/${file.id}/file`);
    expect(screen.getByText(/Glass, Grayscale, 300 dpi, A4/, { selector: "figcaption" })).toBeInTheDocument();
    // Status is read again right after the scan, not only at the next poll.
    const statusReads = () => m.mock.calls.filter(([u, init]) => u === "/api/scan" && init?.method !== "POST").length;
    await vi.waitFor(() => expect(statusReads()).toBeGreaterThan(1));
    expect(screen.getAllByText("Copies")[0]).toBeInTheDocument();
  });

  it("restores validated settings and ignores corrupt ones", async () => {
    localStorage.setItem("overwatch.scan.settings", '{"source":"Platen","resolution":"x"}');
    stub(info());
    page();
    expect(await screen.findByLabelText("Resolution")).toHaveValue("300");
  });

  it("disables Scan when the scanner is off", async () => {
    stub(info({ reachable: false, state: null, adfState: null, capabilities: null }));
    page();
    expect(await screen.findByText("Off or unreachable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Scan" })).toBeDisabled();
  });

  it("shows Share only where files can be shared", async () => {
    stub(info());
    const { unmount } = page();
    await screen.findByRole("button", { name: "Delete scan-20261214-101500.pdf" });
    expect(screen.queryByRole("button", { name: /^Share/ })).not.toBeInTheDocument();
    unmount();
    Object.assign(navigator, { share: vi.fn(), canShare: () => true });
    page();
    expect(await screen.findByRole("button", { name: "Share scan-20261214-101500.pdf" })).toBeInTheDocument();
  });

  it("prefetches the shown scan's file once and shares it synchronously from the tap", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    const canShare = vi.fn(() => true);
    Object.assign(navigator, { share, canShare });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const m = stub(info());
    m.mockImplementation((url: string) =>
      url.endsWith("/file")
        ? gate.then(() => new Response("%PDF-1.4"))
        : Promise.resolve(new Response(JSON.stringify(url === "/api/scans" ? { scans: [file] } : info()))),
    );
    const user = userEvent.setup();
    page();
    // Until the file has arrived there is nothing to hand to the share sheet.
    const preparing = await screen.findByRole("button", { name: `Share ${file.name}` });
    expect(preparing).toHaveTextContent("Preparing…");
    expect(preparing).toBeDisabled();
    release();
    await vi.waitFor(() => expect(preparing).toBeEnabled());
    await user.click(preparing);
    expect(share).toHaveBeenCalledTimes(1);
    expect(share.mock.calls[0]?.[0].files[0]).toMatchObject({ name: file.name, type: "application/pdf" });
    expect(m.mock.calls.filter(([u]) => u.endsWith("/file"))).toHaveLength(1);
    // Support is asked for the scan's own type.
    expect(canShare).toHaveBeenCalledWith({ files: [expect.objectContaining({ type: "application/pdf" })] });
  });

  it("offers Retry when the prefetch fails, and no Share for files over 25 MB", async () => {
    Object.assign(navigator, { share: vi.fn(), canShare: () => true });
    let fail = true;
    const m = stub(info());
    m.mockImplementation((url: string) =>
      url.endsWith("/file")
        ? Promise.resolve(fail ? new Response("", { status: 500 }) : new Response("%PDF-1.4"))
        : Promise.resolve(new Response(JSON.stringify(url === "/api/scans" ? { scans: [file] } : info()))),
    );
    const user = userEvent.setup();
    const { unmount } = page();
    const retry = await screen.findByRole("button", { name: `Retry sharing ${file.name}` });
    expect(retry).toHaveTextContent("Retry");
    fail = false;
    await user.click(retry);
    expect(await screen.findByRole("button", { name: `Share ${file.name}` })).toBeEnabled();
    unmount();
    stub(info(), [{ ...file, bytes: 26 * 1024 * 1024 }]);
    page();
    await screen.findByRole("link", { name: `Download ${file.name}` });
    expect(screen.queryByRole("button", { name: /Share/ })).not.toBeInTheDocument();
  });

  it("prints copies as a JSON body, two-sided only for multi-page scans, and deletes a scan", async () => {
    const multi = { ...file, id: "22222222-2222-4222-8222-222222222222", name: "scan-multi.pdf", pages: 3 };
    const m = stub(info());
    m.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/print") && init?.method === "POST")
        return Promise.resolve(new Response(JSON.stringify({ jobId: 3 }), { status: 201 }));
      if (init?.method === "DELETE") return Promise.resolve(new Response("", { status: 204 }));
      if (url === "/api/print")
        return Promise.resolve(
          new Response(
            JSON.stringify({ configured: true, queue: "hp", printerOn: false, state: "idle", reasons: [], jobs: [] }),
          ),
        );
      return Promise.resolve(new Response(JSON.stringify(url === "/api/scans" ? { scans: [multi, file] } : info())));
    });
    const user = userEvent.setup();
    page();
    const copies = await screen.findByLabelText(`Copies of ${multi.name}`);
    expect(screen.getAllByRole("checkbox", { name: "Two-sided" })).toHaveLength(1);
    await user.clear(copies);
    await user.type(copies, "100");
    expect(screen.getByRole("alert")).toHaveTextContent("Copies must be a whole number from 1 to 99");
    expect(screen.getByRole("button", { name: `Print ${multi.name}` })).toBeDisabled();
    await user.clear(copies);
    await user.type(copies, "2");
    await user.click(screen.getByRole("checkbox", { name: "Two-sided" }));
    await user.click(screen.getByRole("button", { name: `Print ${multi.name}` }));
    await screen.findByText("Queued: the printer is off, it prints once it's switched on");
    const post = sent(m, "POST")[0];
    expect(post?.[0]).toBe(`/api/scans/${multi.id}/print`);
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ copies: 2, sides: "two-sided-long-edge" });
    await user.click(screen.getByRole("button", { name: `Delete ${file.name}` }));
    await screen.findByText(`Deleted ${file.name}`);
    expect(sent(m, "DELETE")[0]?.[0]).toBe(`/api/scans/${file.id}`);
  });

  it("offers only the sizes the selected source can scan", async () => {
    stub(info({ adfState: "ScannerAdfLoaded" }));
    const user = userEvent.setup();
    page();
    const sizes = () => [...screen.getByLabelText("Size").querySelectorAll("option")].map((o) => o.textContent);
    await screen.findByText("Paper loaded");
    expect(sizes()).toEqual(["A4", "Letter", "A5", "10×15 photo", "Full glass"]);
    await user.selectOptions(screen.getByLabelText("Source"), "Adf");
    // The feeder's minimum page is 1748 wide: no 10x15, and "full" is the whole page.
    expect(sizes()).toEqual(["A4", "Letter", "A5", "Full page"]);
  });

  it("explains SCANNER_URL when scanning is not configured", async () => {
    stub({ configured: false, reason: "SCANNER_URL is not set." });
    page();
    expect(await screen.findByText(/Set SCANNER_URL/)).toBeInTheDocument();
  });
});
