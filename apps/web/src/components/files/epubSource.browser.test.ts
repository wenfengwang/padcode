import JSZip from "jszip";
import { expect, it } from "vite-plus/test";

import { openEpub } from "./epubPreview";
import { epubSource } from "./epubSource";

it("shows each SVG view an EPUB image names, from its data: URL inside the page frame", async () => {
  const archive = new JSZip()
    .file(
      "META-INF/container.xml",
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    )
    .file(
      "book.opf",
      '<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="p" href="panels.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
    )
    .file(
      "panels.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="100" height="100" fill="red"/><rect x="100" width="100" height="100" fill="blue"/></svg>',
    )
    .file(
      "chapter.xhtml",
      '<html><body><img src="panels.svg#svgView(viewBox(0,0,100,100))" alt="red"/><img src="panels.svg#svgView(viewBox(100,0,100,100))" alt="blue"/></body></html>',
    );
  const page = await (await openEpub(archive)).page(0);
  const frame = document.createElement("iframe");
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  frame.srcdoc = epubSource(page, false);
  document.body.append(frame);
  try {
    await loaded;
    const images = [...frame.contentDocument!.querySelectorAll("img")];
    expect(images.map((image) => image.src.slice(0, 26))).toEqual([
      "data:image/svg+xml;base64,",
      "data:image/svg+xml;base64,",
    ]);
    const colors = await Promise.all(
      images.map(async (image) => {
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 20;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0, 20, 20);
        return [...context.getImageData(10, 10, 1, 1).data];
      }),
    );
    expect(colors).toEqual([
      [255, 0, 0, 255],
      [0, 0, 255, 255],
    ]);
  } finally {
    frame.remove();
    for (const url of page.assets) URL.revokeObjectURL(url);
  }
});
