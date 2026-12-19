import { fireEvent, render, screen } from "@testing-library/react";
import { useDismissable } from "./dismiss.ts";

function Menu({ path }: { path: string }) {
  const ref = useDismissable(path);
  return (
    <>
      <details ref={ref} data-testid="menu">
        <summary>More</summary>
        <a href="#x">Item</a>
      </details>
      <button type="button">Outside</button>
    </>
  );
}

const menu = () => screen.getByTestId("menu");
const open = () => {
  if (menu() instanceof HTMLDetailsElement) Object.assign(menu(), { open: true });
};

describe("More menu", () => {
  it("closes on a click outside but not inside", () => {
    render(<Menu path="/a" />);
    open();
    fireEvent.pointerDown(screen.getByText("Item"));
    expect(menu()).toHaveAttribute("open");
    fireEvent.pointerDown(screen.getByText("Outside"));
    expect(menu()).not.toHaveAttribute("open");
  });
  it("closes on Escape and returns focus to the summary", () => {
    render(<Menu path="/a" />);
    open();
    screen.getByText("Item").focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(menu()).not.toHaveAttribute("open");
    expect(screen.getByText("More")).toHaveFocus();
  });
  it("leaves Escape pressed elsewhere alone", () => {
    render(<Menu path="/a" />);
    open();
    screen.getByText("Outside").focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(menu()).toHaveAttribute("open");
  });
  it("closes when keyboard focus leaves it", () => {
    render(<Menu path="/a" />);
    open();
    fireEvent.focusOut(screen.getByText("Item"), { relatedTarget: screen.getByText("Outside") });
    expect(menu()).not.toHaveAttribute("open");
  });
  it("closes after navigating", () => {
    const { rerender } = render(<Menu path="/a" />);
    open();
    rerender(<Menu path="/b" />);
    expect(menu()).not.toHaveAttribute("open");
  });
});
