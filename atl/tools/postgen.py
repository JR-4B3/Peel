#!/usr/bin/env python3
"""Hand fixes applied on top of genstubs.py output. Run from ~/atl-hires."""
import re

SRC = 'atl/src/api-impl/'


def sub(path, old, new, count=1):
    p = SRC + path
    s = open(p).read()
    if new in s:
        return
    assert s.count(old) >= 1, (path, old)
    s = s.replace(old, new, count)
    open(p, 'w').write(s)


def body(path, cls_sig, method_sig, new_body):
    """Replace the body of a generated method inside a class."""
    p = SRC + path
    s = open(p).read()
    i = s.index(cls_sig)
    j = s.index(method_sig, i)
    k = s.index('{', j) + 1
    end = s.index('\n\t', k)
    depth, e = 1, k
    while depth:
        if s[e] == '{': depth += 1
        elif s[e] == '}': depth -= 1
        e += 1
    s = s[:k] + '\n' + new_body + '\n\t\t' + s[e - 1:]
    open(p, 'w').write(s)


# Typeface.CustomFallbackBuilder.build() must not return null (Kotlin null check in the app).
body('android/graphics/Typeface.java', 'class CustomFallbackBuilder', 'public android.graphics.Typeface build()',
     '\t\t\treturn android.graphics.Typeface.DEFAULT;')

# Compose records into a RenderNode before it draws in software mode, so recording needs a real canvas.
sub('android/graphics/RecordingCanvas.java', '''	public RecordingCanvas() {
	}''', '''	public RecordingCanvas() {
		super(android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888));
	}''')
body('android/graphics/RenderNode.java', 'class RenderNode', 'public android.graphics.RecordingCanvas beginRecording()',
     '\t\treturn new android.graphics.RecordingCanvas();')
s = open(SRC + 'android/graphics/RenderNode.java').read()
if 'beginRecording(int a0, int a1)' in s:
    body('android/graphics/RenderNode.java', 'class RenderNode', 'public android.graphics.RecordingCanvas beginRecording(int a0, int a1)',
         '\t\treturn new android.graphics.RecordingCanvas();')
