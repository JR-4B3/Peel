#!/usr/bin/env python3
"""List android.* classes and methods an app references that ATL's api-impl does not define.

usage: dexgap.py <app.apk> <api-impl.jar> [extra framework jars/dirs...]
"""
import struct, sys, zipfile
from collections import defaultdict


def uleb(b, o):
    r = s = 0
    while True:
        x = b[o]; o += 1
        r |= (x & 0x7f) << s; s += 7
        if x < 0x80:
            return r, o


class Dex:
    def __init__(self, b):
        self.b = b
        h = struct.unpack_from('<8s4s20sIIIIIIIIIIIIIIIIIIII', b, 0)
        (_, _, _, _, _, _, _, _, _, self.ns, self.so, self.nt, self.to,
         self.np, self.po, self.nf, self.fo, self.nm, self.mo, self.nc, self.co, _, _) = h

    def s(self, i):
        off = struct.unpack_from('<I', self.b, self.so + 4 * i)[0]
        _, off = uleb(self.b, off)
        end = self.b.index(b'\0', off)
        return self.b[off:end].decode('utf-8', 'replace')

    def t(self, i):
        return self.s(struct.unpack_from('<I', self.b, self.to + 4 * i)[0])

    def proto(self, i):
        shorty, ret, params = struct.unpack_from('<III', self.b, self.po + 12 * i)
        ps = []
        if params:
            n = struct.unpack_from('<I', self.b, params)[0]
            ps = [self.t(struct.unpack_from('<H', self.b, params + 4 + 2 * k)[0]) for k in range(n)]
        return '(' + ''.join(ps) + ')' + self.t(ret)

    def method(self, i):
        c, p, n = struct.unpack_from('<HHI', self.b, self.mo + 8 * i)
        return self.t(c), self.s(n), self.proto(p)

    def field(self, i):
        c, ty, n = struct.unpack_from('<HHI', self.b, self.fo + 8 * i)
        return self.t(c), self.s(n), self.t(ty)

    def classes(self):
        for k in range(self.nc):
            cls, _, sup, ifo, _, _, cdata, _ = struct.unpack_from('<IIIIIIII', self.b, self.co + 32 * k)
            name = self.t(cls)
            supn = self.t(sup) if sup != 0xffffffff else None
            ifs = []
            if ifo:
                n = struct.unpack_from('<I', self.b, ifo)[0]
                ifs = [self.t(struct.unpack_from('<H', self.b, ifo + 4 + 2 * j)[0]) for j in range(n)]
            meths, fields = [], []
            if cdata:
                o = cdata
                sf, o = uleb(self.b, o); inf, o = uleb(self.b, o)
                dm, o = uleb(self.b, o); vm, o = uleb(self.b, o)
                for cnt in (sf, inf):
                    idx = 0
                    for _ in range(cnt):
                        d, o = uleb(self.b, o); _a, o = uleb(self.b, o)
                        idx += d; fields.append(self.field(idx)[1:])
                for cnt in (dm, vm):
                    idx = 0
                    for _ in range(cnt):
                        d, o = uleb(self.b, o); _a, o = uleb(self.b, o); _c, o = uleb(self.b, o)
                        idx += d; meths.append(self.method(idx)[1:])
            yield name, supn, ifs, meths, fields


def dexes(path):
    z = zipfile.ZipFile(path)
    return [Dex(z.read(n)) for n in z.namelist() if n.startswith('classes') and n.endswith('.dex')]


OBJECT_METHODS = {"equals", "hashCode", "toString", "getClass", "notify", "notifyAll", "wait", "clone", "finalize"}


def main():
    app, impl = sys.argv[1], sys.argv[2]
    fw = {}  # class -> (super, ifaces, set(name+proto), set(field))
    for d in dexes(impl):
        for name, sup, ifs, meths, fields in d.classes():
            fw[name] = (sup, ifs, {n + p for n, p in meths}, {n for n, _ in fields})
    appdex = dexes(app)
    appclasses = set()
    for d in appdex:
        for name, *_ in d.classes():
            appclasses.add(name)

    def fw_type(t):
        t = t.lstrip('[')
        return t.startswith('Landroid/') and t not in appclasses

    def has_method(c, sig, seen=None):
        seen = seen or set()
        while c and c not in seen:
            seen.add(c)
            if c not in fw:
                if c.startswith('Landroid/'):
                    return False
                # Reached a java.* parent. Object's methods exist; for other java parents, assume present.
                if c == 'Ljava/lang/Object;':
                    return sig.split('(')[0] in OBJECT_METHODS
                return True
            sup, ifs, ms, _ = fw[c]
            if sig in ms:
                return True
            for i in ifs:
                if has_method(i, sig, seen):
                    return True
            c = sup
        return False

    def has_field(c, f):
        while c:
            if c not in fw:
                return not c.startswith('Landroid/')
            sup, ifs, _, fs = fw[c]
            if f in fs:
                return True
            for i in ifs:
                if i in fw and f in fw[i][3]:
                    return True
            c = sup
        return False

    missing_cls = defaultdict(int)
    missing_m = defaultdict(int)
    missing_f = defaultdict(int)
    subclass_of_missing = defaultdict(list)
    for d in appdex:
        for name, sup, ifs, _, _ in d.classes():
            for p in [sup] + ifs:
                if p and fw_type(p) and p not in fw:
                    subclass_of_missing[p].append(name)
        for i in range(d.nm):
            c, n, p = d.method(i)
            if not fw_type(c):
                continue
            c = c.lstrip('[')
            if c not in fw:
                missing_cls[c] += 1
            elif not has_method(c, n + p):
                missing_m[(c, n + p)] += 1
        for i in range(d.nf):
            c, n, _ = d.field(i)
            if not fw_type(c):
                continue
            if c not in fw:
                missing_cls[c] += 1
            elif not has_field(c, n):
                missing_f[(c, n)] += 1

    print('## app classes that extend/implement a missing framework class')
    for p, kids in sorted(subclass_of_missing.items()):
        print(f'{p}  <- {len(kids)}: {" ".join(kids[:4])}')
    print('\n## missing framework classes (refs)')
    for c, k in sorted(missing_cls.items()):
        print(c, k)
    print('\n## missing methods on existing classes')
    for (c, s), k in sorted(missing_m.items()):
        print(c, s)
    print('\n## missing fields on existing classes')
    for (c, f), k in sorted(missing_f.items()):
        print(c, f)


if __name__ == "__main__":
    main()
