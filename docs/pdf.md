# PDF viewer

PDFs render with the bundled pdf.js. Pages are drawn as they scroll into view, and pages far from the reading position give their memory back.

## Find in a PDF

Press **Ctrl+F** (**Cmd+F** on macOS) in a PDF, or click **Find** in the toolbar.

- **Enter** or **↓** goes to the next match, **Shift+Enter** or **↑** to the previous one. **Ctrl/Cmd+G** and **Shift+Ctrl/Cmd+G** do the same while the bar is open. **Esc** closes the bar.
- The count shows the current match and the total, such as `3 / 27`. It searches every page, not only the ones on screen, and starts at the page you are reading. After 10000 matches it stops and shows `10000+`.
- Matching ignores case. Runs of spaces and line breaks count as one space. Ligatures such as `ﬁ` match `fi`.
- A hyphen between two letters is ignored, in the text and in the query. So a word split across lines, such as `diffi-` / `culty`, matches `difficulty`, and `self-supervised` matches at a line break too. As a side effect, `e-mail` also matches `email`.
- A scanned PDF with no text layer has nothing to find.

The text of each page is read once per PDF. A rebuilt PDF is searched again with the same query.

Markdown, HTML and LaTeX previews use the editor's own find widget (Ctrl/Cmd+F). Their whole text is in the page, so it finds everything. In a PDF it would only see the few pages that are drawn, so the viewer uses its own bar there. If the focus is outside the PDF (for example, on the tab), Ctrl/Cmd+F may open the editor's widget instead. Click the page first, or use the **Find** button.
