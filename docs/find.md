# Find in Markdown and LaTeX previews

Press **Ctrl+F** (**Cmd+F** on macOS) in a rendered Markdown file or a LaTeX preview. A find bar opens at the top right. It is the same bar as in PDFs (see [pdf.md](pdf.md)).

- Type to search. The count shows the current match and the total, for example `3 / 27`.
- **Enter** or **↓** goes to the next match, **Shift+Enter** or **↑** to the previous one. **Ctrl/Cmd+G** and **Shift+Ctrl/Cmd+G** do the same while the bar is open.
- **Esc** or **×** closes the bar and clears the highlights.
- The current match is scrolled to the middle of the window, and sideways inside wide code blocks, tables and formulas.

## What matches

- Case is ignored, and any run of spaces, tabs or line breaks counts as one space.
- A match can cross formatting, for example `**deep** learning`. Words in two different blocks (paragraphs, list items, table cells) are kept apart by a space.
- A hyphen between two letters is ignored, as in PDFs, so `e-mail` also finds `email`.
- Formulas are searched as the characters shown, without spaces. The TeX source of a formula is not searched.
- The text box of a block you are editing is not searched.
- At most 10,000 matches are counted (`10000+`).

## Notes

- Matches are painted with the browser's highlight API, so the page itself is not changed. Clicking a block still opens it for editing while the bar is open.
- When the file is saved or edited, the page re-renders and the search runs again without moving the page. Showing another file closes the bar.
- The viewer takes Ctrl/Cmd+F itself, so the editor's own find widget does not open on these pages. That widget does nothing in Cursor. If the focus is outside the page (for example, on the tab), Ctrl/Cmd+F may reach the editor instead. Click the page first.
- HTML files open in their own panel, which still uses the editor's own find widget.
