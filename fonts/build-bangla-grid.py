#!/usr/bin/env -S uv run --script
# /// script
# dependencies = ["fonttools", "uharfbuzz"]     # fontTools saves three times faster with uharfbuzz
# ///
"""Make Bangla Grid, a Bangla terminal font, from Noto Sans Bengali.

A terminal gives every Bangla letter its own fixed cell, though joined letters
need far less room than single ones. This font measures the Bangla words in a
line against the cells they get together, draws all their letters at the one
width that fills those cells, and moves each letter from its cell to where it
belongs. So the words look alike and the gaps between them are equal. For that
the terminal must take its spaces and punctuation from this font too, and give
each letter and spacing vowel sign one cell, as tmux and Claude Code do:
font-codepoint-map and grapheme-width-method in Ghostty's config. Text in another
font or colour splits a line, and each part then gets its own width.

Letters are first put in the order they were typed, because the shaper draws some
signs before their letter. A font can only replace glyphs by looking at their
neighbours, so all counting is done with invisible marker glyphs: a letter's
marker carries a number, and becomes the running total when it is replaced by
looking at the marker before it.

It relies on how Ghostty 1.4 places glyphs (src/font/shaper/harfbuzz.zig), so
look at some Bangla text again after a Ghostty upgrade.

It reads Ubuntu's fonts-noto-extra and JetBrains Mono Nerd Font, and writes
BanglaGrid-Regular.ttf beside this script. ~/.local/share/fonts links to that.
"""
import copy
import math
import unicodedata
from pathlib import Path

from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables import otTables as ot
from fontTools.ttLib.tables.otBase import ValueRecord
from fontTools.varLib.featureVars import sortFeatureList

# Medium, because regular strokes fade at 11 points on a dark background.
NOTO = "/usr/share/fonts/truetype/noto/NotoSansBengali-Medium.ttf"
MAIN = Path.home() / ".local/share/fonts/JetBrainsMonoNerdFontMono-Regular.ttf"
OUT = Path(__file__).with_name("BanglaGrid-Regular.ttf")
FAMILY = "Bangla Grid"

EM = 910                # below Noto's 1000, so letters come out 10% larger and at
                        # 11 points the headline fills one row of pixels
STEP = 26               # font units; every width is a whole number of steps
CELL = 21               # steps in a terminal cell, which is 0.6 em wide
USUAL = 25              # which of the RATIOS most lines get
RATIOS = [1.07 * 1.018**(i - USUAL) for i in range(46)]     # letter widths, against Noto's
LEND = 3                # steps a line may reach into the space on either side

# How far the counts go, with room for a line as wide as a 22 inch monitor.
CELLS = range(241)
GAPS = range(1, 46)
USUAL_SUMS = range(-400, 401)       # steps by which letters at the usual width fall short
SHIFTS = range(-180, 181)           # and letters at the chosen width
SPARE = range(-60, 81)              # steps to share out among the gaps

font, main = TTFont(NOTO), TTFont(MAIN)
order, cmap, main_cmap = font.getGlyphOrder(), font.getBestCmap(), main.getBestCmap()
natural = {g: font["hmtx"][g][0] for g in order}
gsub, gpos, gdef = (font[t].table for t in ("GSUB", "GPOS", "GDEF"))
subst = gsub.LookupList.Lookup

# ---- What each glyph is

# Punctuation comes from the main font. It is here so that it does not split a line.
punctuation = {cmap[ord(c)]: main_cmap[ord(c)] for c in ",.:;()'\"‘’“”–—"}
CIRCLE = "uni25CC"      # the shaper puts it under a sign that a line break cut off
GAP = "gap"             # a space between two words
HOLD = "H"              # an invisible mark for a cell whose glyph is drawn elsewhere
natural.update({g: CELL * STEP for g in punctuation} | {CIRCLE: STEP, GAP: 330})

bangla = [g for g in order if g.endswith("beng") and not g.endswith(".beng") or g.startswith(("uni098", "uni099", "uni09E", "uni09F"))]
marks = [g for g in bangla if not natural[g]] + [HOLD]
letters = [g for g in bangla if natural[g]] + ["dandadeva", "dbldandadeva", CIRCLE, GAP, *punctuation]
I, AA, YA, MOON = "ivowelsignbeng", "aavowelsignbeng", "yapostformbeng", "candrabindubeng"
SIGN = [g for g in letters if g.startswith(("ivowelsign", "evowelsign", "aivowelsign"))]    # typed after its letter, drawn before it
HALF = [g for g in letters if g.endswith("halfbeng")]
REPH = [g for g in bangla if "reph" in g]           # typed before its letter, drawn above it
SECOND = [g for g in letters if g == AA or "aulengthmark" in g or "aumark" in g]     # with a sign before the letter, half of o or au
BASE = [g for g in letters if g not in [*SIGN, *HALF, *REPH, *SECOND, YA]]

# How many cells each glyph stands for, which for a ligature is the sum of its parts.
# A sign and a reph count for none, because HOLD stands in for them.
cells = {g: int(unicodedata.category(chr(c)) not in ("Mn", "Cf")) for c, g in cmap.items()}
cells |= {CIRCLE: 0, GAP: 1, HOLD: 1, "rephbeng": 0} | {g: 0 for g in SIGN}
known = 0
while known < len(cells):
    known = len(cells)
    for lookup in subst:
        for s in lookup.SubTable:
            if s.LookupType == 1:
                if s.mapping.get(AA) == MOON:
                    s.mapping = {}      # it swaps the cells of these two; see the end of step 5
                for a, b in s.mapping.items():
                    if a in cells:
                        cells.setdefault(b, cells[a])
            elif s.LookupType == 4:
                for first, ligatures in s.ligatures.items():
                    for l in ligatures:
                        if all(g in cells for g in [first, *l.Component]):
                            cells.setdefault(l.LigGlyph, sum(cells[g] for g in [first, *l.Component]))
for g in letters:
    cells.setdefault(g, 1)
counted = letters + [g for g in marks if cells.get(g)]

# ---- Outlines

steps = lambda width: max(1, round(width / STEP))
at = lambda g, k: f"{g}.k{k}"            # a letter at one of the RATIOS
sizes = lambda g: [at(g, k) for k in range(len(RATIOS))]
width = {g: 0 for g in marks} | {g: steps(natural[g]) for g in letters}
width |= {at(g, k): steps(natural[g] * r) for g in letters for k, r in enumerate(RATIOS)}


def outline(ttf, g):
    pen = DecomposingRecordingPen(ttf.getGlyphSet())
    ttf.getGlyphSet()[g].draw(pen)
    return pen


def bar(pen, x):
    """Lengthen the headline a step past x, so that rounding cannot open a gap."""
    corners = (x - STEP, HEAD[0]), (x - STEP, HEAD[1]), (x + STEP, HEAD[1]), (x + STEP, HEAD[0])
    pen.moveTo(corners[0])
    for corner in corners[1:]:
        pen.lineTo(corner)
    pen.closePath()


aa = [p for _, args in outline(font, AA).value for p in args]
stem = [y for x, y in aa if x <= min(x for x, _ in aa) + 5]
HEAD = min(stem), max(stem)     # bottom and top of the headline
glyphs = {}
for g in order:
    pen = TTGlyphPen(None)
    if g in punctuation:
        scale = EM / main["head"].unitsPerEm
        outline(main, punctuation[g]).replay(TransformPen(pen, (scale, 0, 0, scale, 0, 0)))
    elif g != CIRCLE:
        shape = outline(font, g)
        shape.replay(pen)
        points = [x for _, args in shape.value for x, y in args if g in letters and HEAD[0] - 8 <= y <= HEAD[1] + 8]
        if points and min(points) <= 12:
            bar(pen, 0)
        if points and max(points) >= natural[g] - 12:
            bar(pen, natural[g])
    glyphs[g] = pen.glyph(), CELL * STEP if g == "space" else natural[g]
blank = TTGlyphPen(None).glyph()
glyphs |= {GAP: (blank, natural[GAP]), HOLD: (blank, 0)}
close = [cmap[ord(c)] for c in ",.:;"]       # to the word before
place = {}      # scale and offset of each letter; it is drawn at the exact ratio, in the middle of its whole steps
for g in letters:
    for name, ratio in zip(sizes(g), RATIOS):
        wide = width[name] * STEP
        if g in punctuation:
            ratio = 1
        place[name] = ratio, (wide - natural[g] * ratio) / 2 - 70 * (g in close)
        pen = TTGlyphPen(glyphs)
        pen.addComponent(g, (place[name][0], 0, 0, 1, round(place[name][1]), 0))
        glyphs[name] = pen.glyph(), wide

# ---- Markers
#
# N cells so far, D usual widths, O chosen widths: running totals
# W the gaps, counted; K the chosen width; R the steps left over
# X a gap's number, and the steps that it and the gaps before it take of those
# B and S before a letter in a new cell; they become Z, the moves for the letters and the gaps before it

num = lambda state, i: f"{state}{'m' if i < 0 else ''}{abs(i)}"
numbers = lambda state, values: [num(state, i) for i in values]
scaled = {name: cells[g] * CELL - width[name] for g in counted for name in ([g] if g in marks else sizes(g))}
tracks = {      # running totals: what each letter adds, and the range of the sum
    "N": ({g: cells[g] for g in counted}, CELLS),
    "D": ({g: scaled[g if g in marks else at(g, USUAL)] for g in counted}, USUAL_SUMS),
    "O": (scaled, SHIFTS),
}
added = {t: sorted(set(adds.values())) for t, (adds, _) in tracks.items()}
markers = ["B", "S", "W", *numbers("W", GAPS), *numbers("K", range(len(RATIOS))), *numbers("Z", SHIFTS), *numbers("R", SPARE)]
markers += [num(f"X{j}_", r) for j in GAPS for r in SPARE]
for t, (_, sums) in tracks.items():
    markers += numbers(t, sums) + numbers(t + "d", added[t])
glyphs |= {m: (blank, 0) for m in markers}

names = list(dict.fromkeys([*order, *glyphs]))
font.setGlyphOrder(names)
font["glyf"].glyphOrder, font["glyf"].glyphs = names, {}
for g in names:
    font["glyf"][g], advance = glyphs[g]
    font["glyf"][g].recalcBounds(font["glyf"])
    font["hmtx"][g] = round(advance), getattr(font["glyf"][g], "xMin", 0)
for t in ("fpgm", "prep", "cvt ", "gasp"):
    if t in font:
        del font[t]
classes = {g: 3 for g in [*marks, *markers]} | {name: 1 for g in letters for name in [g, *sizes(g)]}
gdef.GlyphClassDef.classDefs = {g: c for g, c in gdef.GlyphClassDef.classDefs.items() if c == 3} | classes    # any other glyph splits a line

# ---- Lookups

mark_sets, stage = [], []


def coverage(gs):
    c = ot.Coverage()
    c.glyphs = sorted(set(gs), key=font.getGlyphID)
    return c


def add(kind, subtables, seen=None, only_marks=False, run=True, table=subst):
    """Add a lookup that sees letters and, of the marks, only those given."""
    lookup = ot.Lookup()
    lookup.LookupType, lookup.LookupFlag, lookup.SubTable = kind, 0, subtables
    if seen is not None:
        mark_sets.append(coverage(seen))
        lookup.LookupFlag, lookup.MarkFilteringSet = 0x12 if only_marks else 0x10, len(mark_sets) - 1
    table.append(lookup)
    if run:
        stage.append(len(table) - 1)
    return len(table) - 1


def replace(mapping, run=False):
    s = ot.SingleSubst()
    s.mapping = mapping
    return add(1, [s], run=run)


def insert(mapping, run=False):
    subtables, items = [], sorted(mapping.items(), key=lambda x: font.getGlyphID(x[0]))
    for i in range(0, len(items), 2500):        # small enough for 16-bit offsets
        s = ot.MultipleSubst()
        s.mapping = dict(items[i:i + 2500])
        subtables.append(s)
    return add(2, subtables, run=run)


def action(lookup):
    if lookup is None:
        return []
    r = ot.SubstLookupRecord()
    r.SequenceIndex, r.LookupListIndex = 0, lookup
    return [r]


def when(glyphs, before, after, lookup):
    """Apply a lookup to glyphs between these neighbours; both lists start at the nearest."""
    s = ot.ChainContextSubst()
    s.Format = 3
    s.BacktrackCoverage, s.InputCoverage, s.LookAheadCoverage = [coverage(x) for x in before], [coverage(glyphs)], [coverage(x) for x in after]
    s.SubstLookupRecord = action(lookup)
    return s


def by_previous(rules, previous):
    """rules: glyph -> {what the glyph before it counts as, or None for any: lookup}; previous: glyph -> what it counts as."""
    group = {}
    for g, r in rules.items():
        if sum(map(len, group.values())) + len(r) > 1400 and group:
            yield class_table(group, previous)
            group = {}
        group[g] = r
    yield class_table(group, previous)


def class_table(rules, previous):
    s = ot.ChainContextSubst()
    s.Format, s.Coverage = 2, coverage(rules)
    s.BacktrackClassDef, s.InputClassDef, s.LookAheadClassDef = ot.BacktrackClassDef(), ot.InputClassDef(), ot.LookAheadClassDef()
    kinds = {p: i for i, p in enumerate(dict.fromkeys(previous.values()), 1)}
    s.BacktrackClassDef.classDefs = {g: kinds[p] for g, p in previous.items()}
    s.InputClassDef.classDefs = {g: i for i, g in enumerate(rules, 1)}
    s.LookAheadClassDef.classDefs = {}
    s.ChainSubClassSet = [None]
    for r in rules.values():
        ruleset = ot.ChainSubClassSet()
        ruleset.ChainSubClassRule = []
        for p, lookup in r.items():
            rule = ot.ChainSubClassRule()
            rule.Backtrack, rule.Input, rule.LookAhead = [] if p is None else [kinds[p]], [], []
            rule.SubstLookupRecord = action(lookup)
            ruleset.ChainSubClassRule.append(rule)
        s.ChainSubClassSet.append(ruleset)
    return s


def from_the_end(mapping, after):
    s = ot.ReverseChainSingleSubst()
    s.Format, s.BacktrackCoverage, s.LookAheadCoverage = 1, [], [coverage(after)]
    s.Coverage = coverage(mapping)
    s.Substitute = [mapping[g] for g in s.Coverage.glyphs]
    return s


becomes = {}        # number -> one lookup that turns any marker into its state's marker of that number


def total(state, i, markers):
    if i not in becomes:
        becomes[i] = replace({})
    subst[becomes[i]].SubTable[0].mapping.update({m: num(state, i) for m in markers})
    return becomes[i]


def add_up(state):
    sums = tracks[state][1]
    clip = lambda i: max(sums[0], min(sums[-1], i))
    # Most sums stay near zero, so those come first. That halves the time to shape a line.
    adds, states = numbers(state + "d", added[state]), numbers(state, sums)
    to = {i: total(state, i, adds) for i in sums}
    rules = {m: {i: to[clip(i + d)] for i in sorted(sums, key=abs)} | {None: to[clip(d)]} for m, d in zip(adds, added[state])}
    by_context(list(by_previous(rules, dict(zip(states, sums)))), adds + states, only_marks=True)


def by_context(rules, seen=(), only_marks=False):
    """The first rule that fits a glyph applies."""
    add(6, rules, seen, only_marks)


def but_last(states):
    """Keep the subtables after this one from any marker that another one follows."""
    return when(states, [], [states], None)


tags = lambda g, *states: [g] + [num(t + "d", tracks[t][0][g]) for t in states]

# 1. Put every glyph in the order of the cells, which is the order of typing. Ghostty draws
# the first letter of a cell from that cell, and the rest where the last one ended.
halves = [[HALF] * n for n in range(4)]

# A reph's cell comes first, and a sign's last, unless the other half of o or au has it.
before, after = insert({g: [HOLD, g] for g in HALF + BASE}), insert({g: [g, HOLD] for g in BASE})
rules = [when(HALF + BASE, [HALF], [], None)]
for tail in ([REPH], [[YA], REPH]):
    rules += [when(BASE, [], tail, before), *(when(HALF, [], [*h, BASE, *tail], before) for h in halves)]
by_context(rules, REPH)
by_context([*(when(BASE, [], tail, None) for tail in ([SECOND], [[YA], SECOND])), *(when(BASE, [*h, SIGN], [], after) for h in halves)])
# The sign itself moves into the cell of the first letter.
by_context([when(HALF + BASE, [[s]], [], insert({g: [s, g] for g in HALF + BASE})) for s in SIGN])
by_context([when(SIGN, [], [SIGN], insert({s: [] for s in SIGN}))])
# Noto joins i to some letters, which has to wait until it is in their cell.
join = ot.LigatureSubst()
join.ligatures = {}
for lookup in subst:
    for s in lookup.SubTable:
        if s.LookupType == 4 and I in s.ligatures:
            join.ligatures[I] = s.ligatures.pop(I)
add(4, [join])
# After a tta, whose hook is in the way, the candrabindu stays above the aa.
by_context([when([MOON], [[AA], [g for g in BASE if "tta" in g]], [], replace({MOON: "candrabindualtbeng"}))], [MOON])
# Noto splits a few ligatures of these letters again, which leaves both parts in one cell.
split = [when(["babeng"], [HALF], [], None), when(["nyarabeng"], [["jahalfbeng"]], [], None)]
by_context([when(letters, [SIGN], [], None), *split,
       when([g for g in letters if g not in [YA, *REPH]], [], [], insert({g: ["B", "S", g] for g in letters}))])

# 2. The spaces between two words become gaps, and are counted.
by_context([when(["space"], [letters], [letters], insert({"space": [GAP, "W"]}))])
by_context([*(when(["W"], [[f"W{j}"]], [], replace({"W": f"W{min(GAPS[-1], j + 1)}"})) for j in GAPS),
        when(["W"], [], [], replace({"W": "W1"}))], ["W", *numbers("W", GAPS)], only_marks=True)

# 3. Measure the line, choose its letter width, and give that to all its letters.
insert({g: tags(g, "D", "N") for g in counted}, run=True)
add_up("D")
add_up("N")


def choose(n, short):
    drawn = CELL * n - short
    if not n or drawn <= 0:
        return len(RATIOS) - 1
    return min(range(len(RATIOS)), key=lambda k: abs(math.log(RATIOS[k] / RATIOS[USUAL] * drawn / (CELL * n + 2 * LEND))))


pick = [replace({n: f"K{k}" for n in numbers("N", tracks["N"][1])}) for k in range(len(RATIOS))]
sums = [num(t, i) for t in "DN" for i in tracks[t][1]]
rules = [but_last(sums)]
for n in tracks["N"][1]:
    choice = {num("D", d): choose(n, d) for d in USUAL_SUMS}
    rules += by_previous({num("N", n): {k: pick[k] for k in set(choice.values())}}, choice)
by_context(rules, sums, only_marks=True)
add(8, [from_the_end({g: at(g, k) for g in letters}, [f"K{k}", *(at(g, k) for g in letters)]) for k in range(len(RATIOS))],
    numbers("K", range(len(RATIOS))))

# 4. The widths come in steps, so share out what is still missing over the gaps, last to first.
insert({g: tags(g, "O") for g in scaled}, run=True)
add_up("O")
clip = lambda r: max(SPARE[0], min(SPARE[-1], r))
by_context([but_last(numbers("O", SHIFTS)), *(when([num("O", i)], [], [], replace({num("O", i): num("R", clip(i + 2 * LEND))})) for i in SHIFTS)],
    numbers("O", SHIFTS), only_marks=True)
rules = []
for r in sorted(SPARE, key=abs):
    left = [num(f"X{j}_", q) for j in GAPS for q in SPARE if q - round(q / j) == r]
    rules.append(from_the_end({f"W{j}": num(f"X{j}_", max(-7 * j, min(12 * j, r))) for j in GAPS}, [num("R", r), *left]))
taken = {num(f"X{j}_", r): r for j in GAPS for r in SPARE}
add(8, rules, [*taken, *numbers("W", GAPS), *numbers("R", SPARE)], only_marks=True)

# 5. Move each letter from its cell to where it belongs.
totals = dict(zip(numbers("O", SHIFTS), SHIFTS))
rules = {"B": {i: total("Z", i + LEND, ["B"]) for i in sorted(SHIFTS, key=abs) if i + LEND in SHIFTS} | {None: total("Z", LEND, ["B"])}}
by_context(list(by_previous(rules, totals)), ["B", *totals], only_marks=True)
rules = {"S": {i: total("Z", -i, ["S"]) for i in sorted(SPARE, key=abs)}}
by_context(list(by_previous(rules, taken)), ["S", *taken], only_marks=True)
move = ot.SinglePos()
move.Format, move.ValueFormat, move.Coverage = 2, 4, coverage(numbers("Z", SHIFTS))
shift = {num("Z", i): i for i in SHIFTS}
move.Value = [ValueRecord() for _ in move.Coverage.glyphs]
for value, z in zip(move.Value, move.Coverage.glyphs):
    value.XAdvance = -STEP * shift[z]
moves = add(1, [move], run=False, table=gpos.LookupList.Lookup)

# A candrabindu after an aa goes above the letter before both. Noto swaps the two for that.
for lookup in gpos.LookupList.Lookup:
    for s in lookup.SubTable:
        if s.LookupType == 4 and MOON in s.MarkCoverage.glyphs:
            for anchor in s.BaseArray.BaseRecord[s.BaseCoverage.glyphs.index(AA)].BaseAnchor:
                anchor.XCoordinate = -350

# Signs above and below a letter follow its new width.
for lookup in gpos.LookupList.Lookup:
    if lookup.LookupType != 4:
        continue
    subtables = []
    for s in lookup.SubTable:
        bases = s.BaseCoverage.glyphs
        for names in zip(*([g, *sizes(g)] for g in bases)):
            records = {}
            for g, name, record in zip(bases, names, s.BaseArray.BaseRecord):
                if name in glyphs:
                    records[name] = record = copy.deepcopy(record)
                    ratio, offset = place.get(name, (1, 0))
                    for anchor in filter(None, record.BaseAnchor):
                        anchor.XCoordinate = round(anchor.XCoordinate * ratio + offset)
            t = copy.copy(s)
            t.BaseCoverage, t.BaseArray = coverage(records), ot.BaseArray()
            t.BaseArray.BaseRecord = [records[g] for g in t.BaseCoverage.glyphs]
            subtables.append(t)
    lookup.SubTable = subtables

# ---- Features


def feature(table, tag, lookups):
    record = ot.FeatureRecord()
    record.FeatureTag, record.Feature = tag, ot.Feature()
    record.Feature.FeatureParams, record.Feature.LookupListIndex = None, lookups
    table.FeatureList.FeatureRecord.append(record)
    for script in table.ScriptList.ScriptRecord:
        for language in [script.Script.DefaultLangSys, *(l.LangSys for l in script.Script.LangSysRecord)]:
            if language:
                language.FeatureIndex.append(len(table.FeatureList.FeatureRecord) - 1)
    sortFeatureList(table)


feature(gsub, "calt", stage)
for record in gpos.FeatureList.FeatureRecord:
    if record.FeatureTag in ("kern", "dist"):
        record.Feature.LookupListIndex = [moves] if record.FeatureTag == "dist" else []
gdef.Version, gdef.MarkGlyphSetsDef = 0x00010002, ot.MarkGlyphSetsDef()
gdef.MarkGlyphSetsDef.MarkSetTableFormat, gdef.MarkGlyphSetsDef.Coverage = 1, mark_sets

# ---- Names and metrics

# The line metrics of the main font keep the terminal from rescaling this one.
font["head"].unitsPerEm = EM
for table, fields in {
    "hhea": ("ascent", "descent", "lineGap"),
    "OS/2": ("sTypoAscender", "sTypoDescender", "sTypoLineGap", "usWinAscent", "usWinDescent", "sxHeight", "sCapHeight"),
}.items():
    for field in fields:
        setattr(font[table], field, round(getattr(main[table], field) * EM / main["head"].unitsPerEm))
font["OS/2"].panose.bProportion = 9
font["post"].isFixedPitch = 1
font["post"].formatType = 3
font["name"].names = []
for i, text in {1: FAMILY, 2: "Regular", 3: FAMILY, 4: FAMILY, 6: FAMILY.replace(" ", "") + "-Regular"}.items():
    font["name"].setName(text, i, 3, 1, 0x409)
fresh = OUT.with_suffix(".new")
font.save(fresh)
fresh.replace(OUT)       # not written in place, because a running Ghostty has the old file mapped
