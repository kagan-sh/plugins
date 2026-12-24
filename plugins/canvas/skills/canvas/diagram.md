# Boxes, arrows and text

```json
{"add":"box","as":"web","x":0,"y":100,"label":"web","color":"blue"}
{"add":"box","as":"db","x":340,"y":100,"label":"db"}
{"add":"arrow","from":"web","to":"db","label":"writes"}
{"add":"text","x":0,"y":60,"text":"request path"}
{"add":"path","points":[[900,200],[1000,260]],"color":"red"}
```

Add boxes and their arrows in one call. `y` grows down. Start new work at `right + 200` on
the summary's top, or at `0,0`. Change what exists by id; never redraw it.

- **Box**: without `w` and `h` it is 200 to 320 wide and 80 high or more, to fit its label. Use a
  noun phrase. Leave 80 between boxes. Align a row on `y`, a column on `x`. Overlap only to nest.
- **Arrow**: always bind `from` and `to` (box, note, card or visual). It routes itself and
  follows them; to move it, move its ends. `heads`: `end` (default), `start`, `both`, `none`.
  An `update` with `"from":null` detaches it.
- **Arrow label**: 8 characters at most. It needs a gap of `12 * n + 60` across (a capital, `m` or `w`
  counts twice; add 25 for `both`), or 60 down (80 for `both`). Never fake one with a `text`.
- **Text**: `x,y` is its first baseline. Lines are 20 apart and wrap at 640 wide. Put a title 40
  above its row. Never put a `text` in a box that holds other boxes.

The reply's `layout:` line names each problem your edit caused, such as `b1 label clipped`,
`t9 overlaps t4`, `a7 runs through b3`, `a9 label hidden: needs 99px of clear line`. Fix all of them in
one more edit: grow the box, move things apart, widen the gap or shorten the label. Leave
`older layout notes elsewhere` alone.

Limits: label 200 characters, text 500, path 2 to 2000 points.
