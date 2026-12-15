import { describe, expect, it } from "vite-plus/test";

import { cssImports, rewriteCssUrls } from "./cssUrls";

const resolve = (href: string) =>
  href.startsWith("#") ? href : href.startsWith("missing") ? "" : `blob:${href}`;

describe("rewriteCssUrls", () => {
  it("resolves url() in every spelling the tokenizer accepts", async () => {
    expect(
      await rewriteCssUrls(
        String.raw`a{b:url(a.png);c:URL( "b.png" );d:u\72 l(c.png);e:\75 rl('d.png');f:url(e\ f.png)}`,
        resolve,
      ),
    ).toBe(
      'a{b:url("blob:a.png");c:url("blob:b.png");d:url("blob:c.png");e:url("blob:d.png");f:url("blob:e f.png")}',
    );
  });

  it("resolves the strings and URLs of image sets in every spelling", async () => {
    expect(
      await rewriteCssUrls(
        String.raw`a{b:image-set("a.png" 1x,url(b.png) 2x);c:-WEBKIT-IMAGE-SET('c.png' 1x);d:-webkit-image-s\65t("d.png" type("image/png") 1x)}`,
        resolve,
      ),
    ).toBe(
      'a{b:image-set(url("blob:a.png") 1x,url("blob:b.png") 2x);c:-WEBKIT-IMAGE-SET(url("blob:c.png") 1x);d:-webkit-image-s\\65t(url("blob:d.png") type("image/png") 1x)}',
    );
  });

  it("drops a declaration holding what it cannot resolve, and keeps the rest of the rule", async () => {
    expect(
      await rewriteCssUrls(
        'a{color:red;b:image-set(var(--x) 1x);c:url(bad"url);d:image-set(attr(src) 1x);e:blue}',
        resolve,
      ),
    ).toBe("a{color:red;e:blue}");
  });

  it("shows a missing target as about:blank and leaves other strings alone", async () => {
    expect(
      await rewriteCssUrls(
        'a{b:url(missing.png) red;content:"a.png";font-family:"x.png"}',
        resolve,
      ),
    ).toBe('a{b:url(about:blank) red;content:"a.png";font-family:"x.png"}');
  });

  it("drops a later @import and keeps a namespace URL as written", async () => {
    expect(
      await rewriteCssUrls(
        '@namespace epub url(http://www.idpf.org/2007/ops);a{b:c}@import "x.css";d{e:f}',
        resolve,
      ),
    ).toBe("@namespace epub url(http://www.idpf.org/2007/ops);a{b:c}d{e:f}");
  });

  it("keeps a reference the resolver returns unchanged as it was written", async () => {
    expect(await rewriteCssUrls(String.raw`a{b:url(#x);c:URL( "#y" );d:u\72 l(#z)}`, resolve)).toBe(
      String.raw`a{b:url(#x);c:URL( "#y" );d:u\72 l(#z)}`,
    );
  });
});

describe("cssImports", () => {
  it("reads the imports that open a stylesheet with their conditions", () => {
    expect(
      cssImports(
        String.raw`/* c */ @import "a.css"; @IMPORT url(b\2e css) screen; @import url("c.css") supports(display: grid); p{color:red} @import "late.css";`,
      ),
    ).toEqual({
      imports: [
        { href: "a.css", condition: "" },
        { href: "b.css", condition: "screen" },
        { href: "c.css", condition: "supports(display: grid)" },
      ],
      rest: ' p{color:red} @import "late.css";',
    });
  });
});
