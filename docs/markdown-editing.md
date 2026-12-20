# Editing Markdown in the viewer

Click a block in a rendered Markdown file to edit its source in place. This works in the follow panel and in the Markdown custom editor.

## What you can edit

- Top-level blocks: paragraphs, headings, lists, blockquotes, tables, code blocks, math blocks (`$$ … $$`) and rules.
- Single list items, nested ones included. Click inside an item to edit only that item.
- Raw HTML blocks are not editable. Neither are the LaTeX and HTML previews or PDFs.

## How it works

- **Open:** a plain single click on a block. Links still open. A drag, a double-click (word selection) or a click with a modifier key held selects text instead. The editor opens about 0.2 s after the click, so a double-click can cancel it.
- **Edit:** the block becomes a text box with its Markdown source. The box grows as you type.
- **Done:** press Esc, click outside the box, press Ctrl/Cmd+S, or leave the panel. The edit is written back and the page re-renders.
- **Saving:** the file is saved right after the edit. If the file already had unsaved changes from a text editor, the edit is applied but not saved, so those changes are not saved behind your back. Save the file yourself.
- **Undo:** Ctrl/Cmd+Z works inside the text box. After the edit is written, undo it from the text editor (**Edit as Text** in the Command Palette) or with git.

## Find

Ctrl/Cmd+F opens the viewer's own find bar on rendered Markdown. It does not change the page, so blocks stay clickable while it is open. See [find.md](find.md).

## Safety

- The edit is applied only if the block's lines in the file are still exactly what the text box opened with. If the file changed meanwhile (another editor, git, a build), nothing is written. A message says so and offers **Copy my text**.
- Empty the box to delete the block.
- The viewer only edits Markdown files it is showing. It never writes anywhere else, and the text is never inserted into the page as HTML.

## Edit as text

The **Edit as text** button (top right of the viewer, and in the tab bar) opens the whole file as text, for Markdown, LaTeX and HTML. The **Fast Document Viewer: Edit as Text** command in the Command Palette does the same.
