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

it("loads no image or font a book wrote itself, in any spelling CSS accepts", async () => {
  const svg = btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml" style="width:10px;height:10px;background:red"></div></foreignObject></svg>',
  );
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
  const css = String.raw`
    .escaped { background-image: u\72 l(data:image/svg+xml;base64,${svg}); }
    .set { background-image: image-set("data:image/svg+xml;base64,${svg}" 1x); }
    .webkit { background-image: -WEBKIT-image-set("data:image/svg+xml;base64,${svg}" 1x); }
    .raster { background-image: url(data:image/png;base64,${png}); }
    @font-face { font-family: Authored; src: u\72 l(data:font/woff;base64,AAAAAAAAAAAAAAAA); }`;
  const archive = new JSZip()
    .file(
      "META-INF/container.xml",
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    )
    .file(
      "book.opf",
      '<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
    )
    .file(
      "chapter.xhtml",
      `<html><head><style>${css}</style></head><body><p class="escaped">a</p><p class="set">b</p><p class="webkit">c</p><p class="raster">d</p></body></html>`,
    );
  const page = await (await openEpub(archive)).page(0);
  const frame = document.createElement("iframe");
  const loaded = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  frame.srcdoc = epubSource(page, false);
  document.body.append(frame);
  try {
    await loaded;
    const doc = frame.contentDocument!;
    const background = (name: string) =>
      doc.defaultView!.getComputedStyle(doc.querySelector(`.${name}`)!).backgroundImage;
    for (const name of ["escaped", "set", "webkit"])
      expect(background(name)).not.toContain("data:");
    expect(background("raster")).toContain("blob:");
    const fontFaces = [...doc.styleSheets]
      .flatMap((sheet) => [...sheet.cssRules])
      .filter((rule): rule is CSSFontFaceRule => rule instanceof doc.defaultView!.CSSFontFaceRule);
    expect(fontFaces.map((rule) => rule.style.getPropertyValue("src"))).toEqual([
      'url("about:blank")',
    ]);
  } finally {
    frame.remove();
    for (const url of page.assets) URL.revokeObjectURL(url);
  }
});
