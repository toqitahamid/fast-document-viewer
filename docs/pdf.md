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

Markdown and LaTeX previews use the same find bar; see [find.md](find.md). The editor's own find widget would only see the few PDF pages that are drawn. If the focus is outside the PDF (for example, on the tab), Ctrl/Cmd+F may open the editor's widget instead. Click the page first, or use the **Find** button.

## Why PDFs briefly open as text

The extension sets `workbench.editorAssociations` to `{"*.pdf": "default"}` so it can swap the PDF tab for its own viewer. For a moment the editor opens the file as text. A PDF is binary, so the editor may think it has "unusual line terminators" and ask to remove them. Saving after that would corrupt the PDF.

The extension turns that prompt off for PDFs only (`[pdf]` language default `editor.unusualLineTerminators: "off"`). Other file types keep your setting. If the prompt ever shows for a PDF, click **Ignore**, never **Remove Unusual Line Terminators**.
