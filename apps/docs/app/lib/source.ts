import { createDocsSource } from "@mp-lb/fumadocs-preset";
import { llms } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";
import { docsContentRoute, docsRoute } from "./shared";

export const docs = defineDocs({
  dir: "../../docs/public",
  docs: {
    // The short guides fit in one bundle: keep hydration synchronous.
    async: false,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
});

export const { source, getPageMarkdownUrl, getLLMText } = createDocsSource(
  docs.toFumadocsSource(),
  { docsRoute, docsContentRoute },
);

export const docsLlms = llms(source, { renderPage: getLLMText });
