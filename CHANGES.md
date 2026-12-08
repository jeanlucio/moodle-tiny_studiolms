# Changelog — tiny_studiolms

All notable changes to this plugin are documented here.

---

## [v1.0.3] — 2026-12-08

### Changed
- A YouTube video in a card is now embedded in YouTube's privacy-enhanced mode (`youtube-nocookie.com`), which
  sets no tracking cookies on the people who open the page until they play the video, and a Vimeo video with
  do-not-track (`dnt=1`). Videos already in the content keep their address: insert them again to switch.

### Fixed
- Where a course or activity turns off "Allow AI tools for this course" (Moodle 5.1+), the AI tabs are no longer
  offered there and the server refuses AI requests, whatever AI source the site uses, the AI Hub included.
- The server now refuses an AI request from a user who has not accepted the site's AI usage policy, so a direct
  call cannot skip the dialogue.
- An AI tab now opens on the first acceptance of the AI usage policy instead of staying closed until the next try.

---

## [v1.0.2] — 2026-11-17

### Fixed
- A table block whose saved size was absurdly large, such as content that was edited by hand or generated
  wrongly, could freeze the browser tab when it was opened in the composer. The table is now limited to 50
  rows and 10 columns, the same limits as the setup popup.
- The page script no longer adds a window resize listener every time content is moved, shown or hidden in
  the course editor, so long editing sessions stay light.
- The name of Moodle's own AI shown under an AI Chat reply is now translated, and the AI tabs no longer fall
  back to a fixed English message when their own text cannot be loaded.

### Changed
- The AI Chat no longer sends the author's name and e-mail address to the AI provider with every message.

---

## [v1.0.1] — 2026-11-14

### Changed
- The rows of the resources block popup are now rendered from a Mustache template instead of an HTML string
  built in JavaScript, and the editor measures the table cell padding through the DOM instead of an HTML
  string. The blocks look and work as before.

---

## [v1.0.0] — 2026-10-29

First public release.

### Added
- 19 instructional blocks for the TinyMCE editor, set up through forms with no HTML: stylised heading,
  action button, advanced card (image, YouTube or Vimeo video), accordion, tabs, resources, grid of cards,
  callout, text box, table, profile card, composition chart, bar chart, gauge, and five infographics
  (numbers, steps, features, timeline, comparison).
- A full-screen canvas where a page is put together block by block, reordered, previewed and inserted into
  the editor in one step. Blocks can be reopened and edited after they are saved.
- A library of layouts in tabs: 26 ready-made layouts (English and Brazilian Portuguese), site templates
  managed by the site administrators and read-only for teachers, My templates (save, export and import as
  `.json`) and Favourites. Each card previews the layout with the look of its blocks.
- A Widgets tab with the StudioLMS Widgets filter: cards that insert the live widgets for forum
  participation, the course map and the rules of a quiz. It shows only when the filter is installed and has a
  widget turned on, and warns when the filter is off in the course being edited.
- Optional AI: a single block from a sentence (AI Block), a whole layout from a teaching context (AI Layout)
  and a conversation that proposes a complete page (AI Chat). The AI comes from the AI Hub or Moodle's
  `core_ai`; the plugin stores no API key, and a course that has the AI tools turned off is never sent.
- Alignment and width options for the blocks that do not fill the page, hover effects that respect the
  reduced-motion setting of the system, and a block colour that fills in colours with readable contrast.
- Output that works with screen readers (accordions announce their state, emoji are hidden from them) and
  that shows in full wherever Moodle cleans text, such as forum posts, glossary entries and quiz text.
- Privacy API (templates and favourites are exported and erased per user; official templates are kept and
  anonymised), and events for the creation and deletion of templates.
- Support for Moodle 4.5 to 5.3.
