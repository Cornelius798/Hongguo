// Source-level check for the Discover hero rotation: first 5 cards of page 1
// auto-advance every 5s, pause on hover, dots jump to a card, reset on list
// change. No new requests: rotation only reuses the page-1 list already loaded.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const browseJsx = read('src/components/Browse.jsx');
const browseCss = read('src/components/Browse.css');

// Rotation pool: first 5 cards of page 1, no genre filter, page 1 only.
assert.match(browseJsx, /HERO_ROTATION_MS = 5_000/, 'hero must rotate every 5 seconds');
assert.match(browseJsx, /HERO_MAX_ITEMS = 5/, 'hero must rotate across the first 5 cards');
assert.match(browseJsx, /heroCandidates = !loading && displayedPage === 1 && genre === '' && results\.length > 0/, 'hero pool must be page 1 with no genre filter');
assert.match(browseJsx, /\.slice\(0, HERO_MAX_ITEMS\)/, 'hero pool must take only the first 5 cards');

// Auto-advance: interval modulo the pool size; single card never rotates.
assert.match(browseJsx, /setInterval\(\(\) => \{\s*setHeroIndex\(\(current\) => \(current \+ 1\) % heroCandidates\.length\);?\s*\}, HERO_ROTATION_MS\)/s,
  'hero must advance to the next card every 5 seconds');
assert.match(browseJsx, /if \(heroPaused \|\| heroCandidates\.length <= 1\) return undefined;/,
  'hero must not rotate while paused or with a single card');

// Hover pauses, leaving resumes; the interval restarts after every switch.
assert.match(browseJsx, /onMouseEnter=\{\(\) => setHeroPaused\(true\)\}/, 'hovering the hero must pause rotation');
assert.match(browseJsx, /onMouseLeave=\{\(\) => setHeroPaused\(false\)\}/, 'leaving the hero must resume rotation');
assert.match(browseJsx, /\}, \[heroPaused, heroCandidates\.length, heroIndex\]\)/, 'the 5s countdown must restart after every switch');

// Category switch / next batch rebuilds the list: restart from the first card.
assert.match(browseJsx, /useEffect\(\(\) => \{ setHeroIndex\(0\); \}, \[heroListKey\]\)/,
  'hero must restart from the first card when the list changes');

// Dots: only when more than one card; click jumps to that card; current dot is amber.
assert.match(browseJsx, /\{heroCandidates\.length > 1 && \(/, 'dots must hide when there is only one card');
assert.match(browseJsx, /className=\{`browse-hero-dot\$\{index === heroIndex \? ' active' : ''\}`\}/,
  'the current dot must carry the active class');
assert.match(browseJsx, /onClick=\{\(\) => setHeroIndex\(index\)\}/, 'clicking a dot must jump to that card');

// Fade: background and body remount per card (keyed by series id) and fade in.
assert.match(browseJsx, /<div className="browse-hero-bg" key=\{`bg-\$\{heroItem\.series_id\}`\}/,
  'hero background must remount per card for the fade');
assert.match(browseJsx, /<div className="browse-hero-body" key=\{`body-\$\{heroItem\.series_id\}`\}/,
  'hero body must remount per card for the fade');
assert.match(browseJsx, /onClick=\{\(\) => openSeries\(heroItem\)\}/, 'clicking the hero action must still open the current card');

// CSS: fade keyframes, dots bottom-right, active dot amber.
assert.match(browseCss, /@keyframes browse-hero-fade \{ from \{ opacity: 0; \} to \{ opacity: 1; \} \}/,
  'hero fade keyframes must exist');
assert.match(browseCss, /\.browse-hero-bg \{[^}]*animation: browse-hero-fade \.5s ease;/,
  'hero background must fade in on switch');
assert.match(browseCss, /\.browse-hero-body \{[^}]*animation: browse-hero-fade \.5s ease;/,
  'hero body must fade in on switch');
assert.match(browseCss, /\.browse-hero-dots \{[^}]*right: 24px; bottom: 10px;/,
  'hero dots must sit at the bottom-right of the banner');
assert.match(browseCss, /\.browse-hero-dot\.active \{[^}]*background: var\(--accent\);/,
  'the current dot must be amber');

console.log('browse hero rotation: 5s auto-advance, hover pause, dot jump, list reset passed');
