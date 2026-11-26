<p align="center">
  <img src="icon-512.png" width="256" alt="WrightDisc icon — a holographic disc with a laser-etched W">
</p>

<h1 align="center">WrightDisc</h1>

<p align="center"><strong>ATRAC3+ CD ISO maker for Sony ATRAC CD Walkmans</strong><br>
by <strong>GlitchedDot</strong></p>

WrightDisc makes ATRAC3+ CDs that play in Sony ATRAC CD Walkmans —
discs like the ones Sony's SonicStage used to make, for players
like the D-NE1. Sony discontinued that whole world years ago, and
SonicStage itself is abandonware that barely runs on anything
modern. WrightDisc replaces the one SonicStage job that mattered:
take your music, get a working ATRAC3+ CD.

It works the way the real discs work. The authoring recipe was
reverse-engineered from the genuine article and proven on real
hardware — discs authored by WrightDisc play in an actual D-NE1.

## Made with AI

WrightDisc was built by **GlitchedDot** working with **Candy
Pebbles**, an AI assistant. The reverse-engineering harness, the
authoring core, and all three apps were developed in that
collaboration — the AI wrote and debugged code, ran the analysis,
and drafted documentation like this README; GlitchedDot directed
the work, supplied the hardware and the ground-truth discs, and
personally verified every result on a real D-NE1. Local AI models
(Qwen, via Ollama) pitched in on parts of the native ports.

Nothing in this project is claimed as proven because the AI said
so. It is proven because the discs play.

## What it does

- **Encodes your music to ATRAC3+** at any of nine bitrates —
  48, 64, 96, 128, 160, 192, 256, 320, or 352 kbps — every one
  of them verified on real D-NE1 hardware.
- **Fills the disc the way you tell it to.** A fill planner
  offers a fixed bitrate, a uniform fill (every track at the
  highest rung that fits), or a mixed fill between a minimum
  and maximum — and every track can individually be set to
  Auto, Target, At least, At most, or Exactly.
- **Organizes tracks into groups** — the playlists of the ATRAC
  CD world. The player navigates by them, and every track
  belongs to exactly one.
- **Refuses to overfill.** The capacity gate checks the plan
  against the blank size before anything is built; a disc that
  doesn't fit is refused, never truncated.
- **Hands you an ISO.** WrightDisc makes the disc image; you
  burn it as a plain single-session image with whatever burning
  app you like. That's the whole job, done properly.

## The three forms

All three share one proven authoring core — the self-test disc
comes out byte-identical from each — so pick whichever fits.

### Web app

Runs entirely in your browser, on GitHub Pages or from a local
server. Nothing is uploaded anywhere; all decoding, encoding,
and authoring happens in the tab. The encoder runs as
WebAssembly, authoring is parallel, and progress is live: each
track's row fills green while it encodes and blue while it
authors. If the page refreshes mid-build, a checkpoint lets you
resume instead of starting over. Playlist and Settings live in
draggable windows, tracks drag between groups, and the glass
and wallpaper are yours to theme.

### Mac app (`native-pure/`)

A native macOS app (SwiftUI), universal binary (Intel + Apple
Silicon), macOS 13 or later. Audio is decoded by AVFoundation,
so every format your Mac understands is welcome. Settings
arrive as paper-roll sheets that unroll from the title bar.

### Windows app (`native-win/`)

A native Windows app (WinUI 3) for Windows 10 (1809+) / 11,
64-bit. Decoding is handled by ffmpeg, so its format appetite
is wide. The build also produces a **standalone single .exe** —
one file that unpacks itself on first run, for people who
don't want to keep a folder of files around.

## Use it (web app)

Run it locally (Mac Terminal):

    cd <this folder>
    python3 -m http.server 8000

Then open http://localhost:8000 in Safari. (On the GitHub Pages
site, just open the page.)

1. Drag audio files onto the page — or drag a whole folder, or
   pick one with the folder picker: folders are searched up to
   2 levels deep and every audio file inside is added in path
   order. Tags are read from ID3v2 or ID3v1; anything missing
   falls back to the file name and can be edited in the list.
2. Arrange tracks into groups — each group is a playlist on
   the disc.
3. Choose how the disc fills (fixed, uniform, or mixed) and
   the blank size. The meter shows the planned fill; the build
   refuses if the disc would overflow.
4. Build ISO. The page encodes every track, encrypts and
   authors the disc with the hardware-proven recipe, and
   downloads `atrac-disc.iso` (name it what you like in
   Settings).

   (While it works, the stage performs: at idle the disc
   hovers and globe-spins over its shadow. On Build, the spin
   settles, a top-loading drive slides in from the left, the
   disc tilts into the well and the semi-transparent lid
   closes. Each track's title flies in from the right and is
   sucked into the drive as the track is buffered, then the
   disc spins under the lid while the red laser tracks outward
   with true CD geometry — fast across the inner tracks,
   slower toward the rim — as the data is written. When the
   build finishes, the lid opens, the disc is placed into a
   jewel case, the case closes, the drive fades away and the
   case glides to center. The laser's position — 8 stops, 45
   degrees apart — can be chosen in the Laser position menu;
   the choice is remembered between visits.)
5. Burn the ISO as a plain single-session disc image.

## The work behind it

None of this was documented. Sony never published the ATRAC CD
format, so making a disc without SonicStage meant taking the
real thing apart until it explained itself:

- **The format was reverse-engineered from genuine discs.**
  SonicStage-burned CDs and Sony's own OpenMG binaries — run
  under an emulation harness, compared byte by byte — gave up
  the layout: the group structure, the table of contents, the
  secure headers, the encryption, all of it.
- **Four bytes unlocked the bitrates.** What looked like a
  constant turned out to be a per-track stream descriptor
  whose last byte declares the track's frame size. Finding
  that turned a 64 kbps-only author into one that writes any
  of the nine standard bitrates.
- **The encryption had to be exact.** The payload cipher is
  reproduced bit-for-bit — and then, in the web app, made
  roughly 85× faster with a WebAssembly implementation that
  produces identical output.
- **The encoder needed two fixes.** The open-source atracdenc
  encoder carries a flaw that muffles the middle bitrates
  (fixed by thinning quantizer word lengths before dropping
  units) and a phase-wrap loop that could spin forever on
  certain tracks (fixed at the source; output is byte-identical
  on everything that ever finished).
- **Proof meant hardware.** Every claim above was settled the
  same way: burn the disc, put it in the D-NE1, listen. The
  full nine-rung bitrate ladder passed that test.

## Building the native apps

**Mac** — in Terminal (macOS), from the `native-pure/` folder:

    ./build-app.sh

You need Apple's Command Line Tools and CMake; the script
stops early with the exact fix if either is missing, and
builds everything else itself — including the encoder and its
statically-linked libraries — from the pinned sources in the
tree. Nothing is taken from Homebrew at runtime. See
`native-pure/NOTES.md` for the details and design notes.

**Windows** — from the `native-win/` folder, build with
Visual Studio's MSBuild via the included script:

    build-app.cmd

The build downloads its pinned tools (CMake, ffmpeg,
libsndfile) and verifies each by SHA-256 before use, and
produces both the app folder and the standalone single .exe.
See `native-win/NOTES.md` for the design and the self-test.

## License

WrightDisc is Copyright (C) 2026 GlitchedDot, licensed under
the **GNU General Public License, version 3** — see `LICENSE`.

Third-party components (the atracdenc encoder, libsndfile,
ffmpeg, KissFFT, libgha) keep their own licenses; the full
notices are in `THIRD-PARTY-NOTICES.md`, and the LGPL-2.1
text is in `LGPL-2.1.txt`.

---

## Easter eggs

### The collection

Little human moments found inside Sony's OpenMG code while reverse-engineering it. Collected during the project, at the author's request — and still growing: more of these turn up as the reverse engineering continues.

## #1 — "OpenMG oh my god!!"

- **What:** The message text of an OMGException thrown by pfcom's ProcessFile constructor path — exception code `(0x2)`, tag `<8858>`, core string: **"OpenMG oh my god!!"**
- **Found:** 2026-10-29, harness run 153 (Unicorn SAL emulation of Sony's own binaries). The ctor had just read maclist1.dat in full (21,420 bytes) at its real repository path when it threw; the harness's log caught the message being assembled (`swprintf … ' - OpenMG oh my god!!'`).
- **Why it stayed hidden so long:** Reaching this throw requires the maclist database invoke to do its *full* processing, which only happened once the harness's fake CoCreateGuid answer (constant bytes 00 01 02…0f) was replaced with the genuine TypeLib GUID {317B92BE-B04A-4EF6-BC04-02346DEFDB20} from Lola's Toshiba registry. Under every earlier configuration the flow died earlier (at the (0x303) "bad ProcessFile MAC" wall), so this string never executed.
- **Lola's note:** "Doubt anyone else found that" — plausibly true: it only fires deep inside a failing ProcessFile construction, in code paths essentially nobody outside Sony ever ran under a microscope.
- **Postscript (Session 18, same day):** the throw turned out to be a null-guard assertion — FUN_65103e50 throws it when a DB-state object's core pointer is NULL, i.e. "you used this before initializing it," with a joke for a message. Programmer-error, not a data verdict.

## #2 — "hayappon !"

- **What:** A standalone string in salwrap.dll's .rdata at VA 0x65139844, sitting between "EKB/" and "Debugger is present" in the ICV/restore string group.
- **Found:** 2026-10-29, Session 18, during a string census of the (0x2) throw's neighborhood. No context recovered yet — just the word, an exclamation mark, and twenty years of silence. (Possibly a dev's handle or an in-joke; unclaimed.)

## #3 — "poi poi poi poi"

- **What:** A four-"poi" variant string, salwrap.dll .rdata VA 0x651398ac. The three-poi "poi poi poi" (the salexec engine's deliberate-throw message from the harness's early days) was already known; this is its bigger sibling.
- **Found:** 2026-10-29, Session 18, same census.

## #4 — "OpenMG oh my god!" (one exclamation mark)

- **What:** The (0x302) exception message in FUN_65109380's failure tail — the one-`!` sibling of entry #1's two-`!` (0x2) message. A whole family of escalating oh-my-gods, each with its own error code.
- **Found:** 2026-10-29, Session 18, while dissecting FUN_65109380 (the maclist/ICV load-verify method). This branch was not taken in our runs — the string was read from the binary, not caught in flight.

## #5 — "at3 decoder: oh my god"

- **What:** A debug/log string inside omgconv2.dll at FUN_6193ec54: **"at3 decoder: oh my god"** — no exclamation marks this time; the family is growing dialects.
- **Found:** 2026-11-02, Session 46, during the Ghidra decompilation sweep of omgconv2.dll (the conversion engine whose PCMTOATP path drives nc.ocm — the session that superseded the Session 45 wall). Read from the decomp, not caught in flight.
- **Filed:** 2026-11-02 at Lola's word ("File it and continue"), after being surfaced unfiled in the Session 46 report.

## #6 — "OpenMG oh my god!!!" (three exclamation marks)

- **What:** A third sibling in the oh-my-god family: the string **"OpenMG oh my god!!!"** in salwrap.dll's .rdata at VA 0x6513968c, in the EKB string group — it sits between "bad newest ekb version" and "bad ProcessFile MAC". Read from the binary, not caught in flight.
- **Found:** 2026-11-06, in a second-pass string census Lola asked for while the DiscWright Windows app work was in flight — 857 unique binaries across all four corpora on hand (both Toshiba trees, the ULTIMATE OpenMG set, the batch2 Sony Shared tree), ASCII and UTF-16 strings from each. The Session 18 census had walked this exact neighborhood (entry #1's string is two entries away at 0x65139630) and missed it.
- **The family, complete:** "oh my god!" (one mark, ICV restore — entry #4), "oh my god!!" (two, the maclist/ProcessFile constructor — entry #1), "oh my god!!!" (three, the EKB path). The worse the failure, the more punctuation.

## #7 — "Botamoti": a core module named after a sweet

- **What:** Botamoti.dll and botamoti.ocm are real, shipped OpenMG components — version resource "Botamoti Module", Copyright 1999-2007 Sony Corporation. *Botamochi* (ぼたもち) is a Japanese sweet made of glutinous rice and sweet azuki paste. The module sits in salwrap.dll's ICV module list (alongside l3.ocm, init2.ocm, region.ocm, kdrm.ocm) and is referenced by pfcom.dll and OMGUtils.dll — in a directory where every other module is named for its function (ekbman, kdrm, icv), this one is named for a dessert.
- **Found:** 2026-11-06, same second-pass census. No joke strings inside the module itself; the codename that shipped is the trace.
- **Filed:** 2026-11-06 at Lola's word, together with entry #6.
