import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { pagePaths, pages } from "./pages";
import { renderPage } from "./renderPage";

const connect = vi.hoisted(() => vi.fn());
vi.mock("./hooks/useReceiverSession", () => ({
  useReceiverSession: () => ({ session: null, connect }),
}));

const content = (html: string) => {
  const element = document.createElement("div");
  element.innerHTML = html;
  return element;
};

describe("pages", () => {
  beforeEach(() => {
    connect.mockReset();
    vi.stubGlobal("scrollTo", vi.fn());
  });

  it.each(pagePaths)("puts the details of %s in its HTML", (path) => {
    const { head, body } = renderPage(path);
    const tags = content(head);

    expect(tags.querySelector("title")).toHaveTextContent(pages[path].title);
    expect(tags.querySelector("meta[name=description]")).toHaveAttribute(
      "content",
      pages[path].description
    );
    expect(tags.querySelector("link[rel=canonical]")).toHaveAttribute(
      "href",
      `https://simpleshare.vercel.app${path}`
    );
    expect(content(body).querySelector("title, meta, link")).toBeNull();
  });

  it("has the home page's text in its HTML, without anything hidden", () => {
    const { body } = renderPage("/");

    expect(body).toContain("Are my files stored anywhere?");
    expect(body).not.toMatch(/opacity:\s*0/);
    expect(renderPage("/how-it-works").body).not.toMatch(/opacity:\s*0/);
  });

  it("updates the title and scrolls up when a link is followed", async () => {
    render(
      <MemoryRouter>
        <App />
      </MemoryRouter>
    );
    expect(document.title).toBe(pages["/"].title);

    await userEvent.click(screen.getByRole("link", { name: "How it works" }));

    expect(document.title).toBe(pages["/how-it-works"].title);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("accepts a code that was typed before the scripts ran", async () => {
    render(
      <MemoryRouter initialEntries={["/receive"]}>
        <App />
      </MemoryRouter>
    );
    // Set without an event, as React never saw it being typed.
    const input = screen.getByPlaceholderText<HTMLInputElement>("Share Code");
    input.value = "AB12";

    await userEvent.type(input, "{Enter}");

    expect(connect).toHaveBeenCalledWith("ab12");
  });
});
