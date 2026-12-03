#!/usr/bin/env python3
"""Generate Java stubs in ATL's api-impl for android.* APIs an app references but ATL lacks.

usage: genstubs.py <app.apk> <api-impl.jar> <android.jar> <atl/src/api-impl> [--dry-run]

Stubs return default values. They exist so the app's classes load and calls do not throw
NoSuchMethodError. They do not implement behaviour.
"""
import os, re, struct, sys, zipfile
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dexgap import dexes  # noqa: E402

ACC_PUBLIC, ACC_PRIVATE, ACC_PROTECTED, ACC_STATIC, ACC_FINAL = 1, 2, 4, 8, 0x10
ACC_INTERFACE, ACC_ABSTRACT, ACC_SYNTHETIC, ACC_ENUM, ACC_BRIDGE, ACC_VARARGS = 0x200, 0x400, 0x1000, 0x4000, 0x40, 0x80


# ---------- class-file reader ----------
class ClassFile:
    def __init__(self, b):
        o = 8
        n = struct.unpack_from('>H', b, o)[0]; o += 2
        cp = [None] * n
        i = 1
        while i < n:
            tag = b[o]; o += 1
            if tag == 1:
                ln = struct.unpack_from('>H', b, o)[0]; o += 2
                cp[i] = b[o:o + ln].decode('utf-8', 'replace'); o += ln
            elif tag in (3, 4):
                cp[i] = ('num', tag, b[o:o + 4]); o += 4
            elif tag in (5, 6):
                cp[i] = ('num', tag, b[o:o + 8]); o += 8; i += 1
            elif tag in (7, 8, 16, 19, 20):
                cp[i] = ('ref', tag, struct.unpack_from('>H', b, o)[0]); o += 2
            elif tag == 15:
                o += 3
            else:
                o += 4
            i += 1
        self.cp = cp
        self.access, this, sup = struct.unpack_from('>HHH', b, o); o += 6
        self.name = self.cls(this)
        self.super = self.cls(sup) if sup else None
        ni = struct.unpack_from('>H', b, o)[0]; o += 2
        self.ifaces = [self.cls(struct.unpack_from('>H', b, o + 2 * k)[0]) for k in range(ni)]; o += 2 * ni
        self.throws = {}
        self.fields, o = self.members(b, o)
        self.methods, o = self.members(b, o)
        na = struct.unpack_from('>H', b, o)[0]; o += 2
        self.inner_flags = {}
        for _ in range(na):
            an, ln = struct.unpack_from('>HI', b, o); o += 6
            if cp[an] == 'InnerClasses':
                cnt = struct.unpack_from('>H', b, o)[0]
                for k in range(cnt):
                    ic, oc, nm, fl = struct.unpack_from('>HHHH', b, o + 2 + 8 * k)
                    self.inner_flags[self.cls(ic)] = fl
            o += ln

    def cls(self, i):
        return self.cp[self.cp[i][2]]

    def members(self, b, o):
        n = struct.unpack_from('>H', b, o)[0]; o += 2
        out = []
        for _ in range(n):
            acc, ni, di, na = struct.unpack_from('>HHHH', b, o); o += 8
            const = None
            for _ in range(na):
                an, ln = struct.unpack_from('>HI', b, o); o += 6
                if self.cp[an] == 'ConstantValue':
                    const = self.constant(struct.unpack_from('>H', b, o)[0])
                elif self.cp[an] == 'Exceptions':
                    ne = struct.unpack_from('>H', b, o)[0]
                    self.throws[(self.cp[ni], self.cp[di])] = [self.cls(struct.unpack_from('>H', b, o + 2 + 2 * k)[0]) for k in range(ne)]
                o += ln
            out.append((acc, self.cp[ni], self.cp[di], const))
        return out, o

    def constant(self, i):
        e = self.cp[i]
        if isinstance(e, tuple) and e[0] == 'num':
            _, tag, raw = e
            if tag == 3: return struct.unpack('>i', raw)[0]
            if tag == 4: return struct.unpack('>f', raw)[0]
            if tag == 5: return struct.unpack('>q', raw)[0]
            if tag == 6: return struct.unpack('>d', raw)[0]
        if isinstance(e, tuple) and e[0] == 'ref' and e[1] == 8:
            return self.cp[e[2]]
        return None


# ---------- descriptor helpers ----------
def split_desc(d):
    """'(ILjava/lang/String;)V' -> (['I', 'Ljava/lang/String;'], 'V')"""
    params, i = [], 1
    while d[i] != ')':
        j = i
        while d[j] == '[': j += 1
        if d[j] == 'L': j = d.index(';', j)
        params.append(d[i:j + 1]); i = j + 1
    return params, d[i + 1:]


PRIM = {'I': 'int', 'J': 'long', 'Z': 'boolean', 'B': 'byte', 'S': 'short', 'C': 'char', 'F': 'float', 'D': 'double', 'V': 'void'}


def jtype(t):
    dims = len(t) - len(t.lstrip('['))
    t = t[dims:]
    base = PRIM[t] if t in PRIM else t[1:-1].replace('/', '.').replace('$', '.')
    return base + '[]' * dims


def default_ret(t):
    if t == 'V': return None
    if t == 'Z': return 'false'
    if t in PRIM: return '0'
    if t == 'Ljava/lang/String;': return 'null'
    if t == 'Landroid/graphics/Insets;': return 'android.graphics.Insets.NONE'
    if t.startswith('['): return f'new {jtype(t)[:-2]}[0]' if t.count('[') == 1 else 'null'
    if t in ('Ljava/util/List;', 'Ljava/util/Collection;'): return 'new java.util.ArrayList()'
    if t == 'Ljava/util/Set;': return 'new java.util.HashSet()'
    if t == 'Ljava/util/Map;': return 'new java.util.HashMap()'
    return 'null'


def default_arg(t):
    if t == 'Z': return 'false'
    if t in PRIM: return f'({PRIM[t]}) 0'
    return f'({jtype(t)}) null'


def refs_in_desc(d):
    ps, r = split_desc(d)
    return [x.lstrip('[') for x in ps + [r] if x.lstrip('[').startswith('L')]


def outer_of(c):
    """'Landroid/a/B$C$D;' -> 'Landroid/a/B;'"""
    n = c[1:-1]
    return 'L' + n.split('$')[0] + ';'


def simple(c):
    return c[1:-1].rsplit('/', 1)[-1].split('$')[-1]


def modifiers(acc, iface):
    m = []
    if acc & ACC_PUBLIC: m.append('public')
    elif acc & ACC_PROTECTED: m.append('protected')
    if acc & ACC_STATIC: m.append('static')
    if acc & ACC_ABSTRACT and not iface: m.append('abstract')
    return m


# ---------- main ----------
SKIP = {('Landroid/view/View;', 'draw(Landroid/graphics/Canvas;)V')}
NONSTATIC_TARGETS = set()


def main():
    app, impl, sdk, src = sys.argv[1:5]
    dry = '--dry-run' in sys.argv

    atl = {}  # class -> (super, ifaces, methods{name+desc}, fields{name})
    for d in dexes(impl):
        for name, sup, ifs, meths, fields in d.classes():
            atl[name] = (sup, ifs, {n + p for n, p in meths}, {n for n, _ in fields})

    # classes ATL gets from the boot classpath (libcore), e.g. android.system.Os
    for boot in sys.argv[5:]:
        if boot.startswith('--'): continue
        bz = zipfile.ZipFile(boot)
        for n in bz.namelist():
            if not n.endswith('.class'): continue
            cf = ClassFile(bz.read(n))
            atl['L' + cf.name + ';'] = ('L' + cf.super + ';' if cf.super else None, ['L' + i + ';' for i in cf.ifaces],
                                       {m[1] + m[2] for m in cf.methods}, {f[1] for f in cf.fields})
    sdkz = zipfile.ZipFile(sdk)
    sdk_cache = {}

    def sdkcls(c):
        if c not in sdk_cache:
            try:
                sdk_cache[c] = ClassFile(sdkz.read(c[1:-1] + '.class'))
            except KeyError:
                sdk_cache[c] = None
        return sdk_cache[c]

    appdex = dexes(app)
    appclasses = {n for d in appdex for n, *_ in d.classes()}

    want_m = defaultdict(set)   # class -> {name+desc}
    want_f = defaultdict(set)   # class -> {name}
    types = set()
    for d in appdex:
        for i in range(d.nt):
            types.add(d.t(i).lstrip('['))
        for i in range(d.nm):
            c, n, p = d.method(i)
            want_m[c.lstrip('[')].add(n + p)
        for i in range(d.nf):
            c, n, _ = d.field(i)
            want_f[c].add(n)
        for name, sup, ifs, _, _ in d.classes():
            for p in [sup] + ifs:
                if p: types.add(p)

    def is_fw(c):
        return c.startswith('Landroid/') and sdkcls(c) is not None

    def atl_has_method(c, sig, seen=None):
        seen = seen if seen is not None else set()
        while c and c not in seen:
            seen.add(c)
            if c not in atl:
                if c.startswith('Landroid/'):
                    return False
                if c == 'Ljava/lang/Object;':
                    return sig.split('(')[0] in ('equals', 'hashCode', 'toString', 'getClass', 'notify', 'notifyAll', 'wait', 'clone', 'finalize')
                return True
            sup, ifs, ms, _ = atl[c]
            if sig in ms: return True
            if any(atl_has_method(i, sig, seen) for i in ifs): return True
            c = sup
        return False

    def atl_has_field(c, f):
        while c:
            if c not in atl: return not c.startswith('Landroid/')
            sup, ifs, _, fs = atl[c]
            if f in fs or any(i in atl and f in atl[i][3] for i in ifs): return True
            c = sup
        return False

    def sdk_lookup_method(c, sig):
        """Find declaring sdk class + member for c.sig, walking supers."""
        seen = set()
        stack = [c]
        while stack:
            k = stack.pop(0)
            if k in seen or not k: continue
            seen.add(k)
            cf = sdkcls(k)
            if not cf: continue
            for acc, n, dsc, _ in cf.methods:
                if n + dsc == sig and not acc & (ACC_PRIVATE | ACC_SYNTHETIC):
                    return k, (acc, n, dsc)
            stack += ['L' + cf.super + ';' if cf.super else None] + ['L' + i + ';' for i in cf.ifaces]
        return None, None

    def sdk_lookup_field(c, f):
        seen, stack = set(), [c]
        while stack:
            k = stack.pop(0)
            if k in seen or not k: continue
            seen.add(k)
            cf = sdkcls(k)
            if not cf: continue
            for m in cf.fields:
                if m[1] == f and not m[0] & ACC_PRIVATE:
                    return k, m
            stack += ['L' + cf.super + ';' if cf.super else None] + ['L' + i + ';' for i in cf.ifaces]
        return None, None

    # gen[class] = {'methods': set of (acc,n,d), 'fields': set}
    gen = defaultdict(lambda: {'methods': set(), 'fields': set()})
    queue = [t for t in types if is_fw(t) and t not in atl]

    def need_class(c):
        if is_fw(c) and c not in atl and c not in gen:
            gen[c]
            queue.append(c)

    def need_types_of(dsc):
        for t in refs_in_desc(dsc):
            need_class(t)

    # missing members on classes that exist in ATL, or on classes we generate
    for c in list(want_m):
        if not is_fw(c): continue
        for sig in want_m[c]:
            if c in atl and atl_has_method(c, sig): continue
            owner, m = sdk_lookup_method(c, sig)
            if not m: continue
            if owner in atl and atl_has_method(owner, sig): continue
            gen[owner]['methods'].add(m)
            need_class(owner); need_types_of(m[2])
    for c in list(want_f):
        if not is_fw(c): continue
        for f in want_f[c]:
            if c in atl and atl_has_field(c, f): continue
            owner, m = sdk_lookup_field(c, f)
            if not m: continue
            if owner in atl and atl_has_field(owner, f): continue
            gen[owner]['fields'].add(m)
            need_class(owner); need_types_of(m[2] if m[2].startswith('(') else '()' + m[2])

    # closure over missing classes: supers, interfaces, outers, abstract methods
    while queue:
        c = queue.pop()
        gen[c]
        cf = sdkcls(c)
        if '$' in c[1:-1]:
            need_class(outer_of(c))
            # intermediate outers too
            parts = c[1:-1].split('$')
            for k in range(1, len(parts)):
                need_class('L' + '$'.join(parts[:k]) + ';')
        for p in ([cf.super] if cf.super else []) + cf.ifaces:
            need_class('L' + p + ';')
        if c not in atl:
            for acc, n, dsc, _ in cf.methods:
                if acc & ACC_ABSTRACT and not acc & ACC_SYNTHETIC:
                    gen[c]['methods'].add((acc, n, dsc)); need_types_of(dsc)

    # types used in generated member signatures must exist
    changed = True
    while changed:
        changed = False
        for c in list(gen):
            for (_, _, dsc) in list(gen[c]['methods']):
                for t in refs_in_desc(dsc):
                    if is_fw(t) and t not in atl and t not in gen:
                        need_class(t); changed = True
            while queue:
                k = queue.pop(); cf = sdkcls(k)
                for p in ([cf.super] if cf.super else []) + cf.ifaces:
                    need_class('L' + p + ';')
                if '$' in k[1:-1]: need_class(outer_of(k))
                for acc, n, dsc, _ in cf.methods:
                    if acc & ACC_ABSTRACT and not acc & ACC_SYNTHETIC:
                        gen[k]['methods'].add((acc, n, dsc))
                changed = True

    def sdk_supertypes(c):
        seen, stack = [], [c]
        while stack:
            k = stack.pop()
            cf = sdkcls(k)
            if not cf: continue
            for p in ([cf.super] if cf.super else []) + cf.ifaces:
                pk = 'L' + p + ';'
                if pk not in seen:
                    seen.append(pk); stack.append(pk)
        return seen

    for c in list(gen):
        cf = sdkcls(c)
        if c in atl or cf.access & (ACC_INTERFACE | ACC_ABSTRACT): continue
        abstract = set()
        for k in sdk_supertypes(c):
            kcf = sdkcls(k)
            for a, n, d, _ in kcf.methods:
                if a & ACC_ABSTRACT: abstract.add(n + d)
        for a, n, d, _ in cf.methods:
            if n + d in abstract and not a & (ACC_SYNTHETIC | ACC_STATIC | ACC_PRIVATE):
                gen[c]['methods'].add((a, n, d))
                for t in refs_in_desc(d): need_class(t)
    while queue:
        k = queue.pop(); kcf = sdkcls(k)
        for p in ([kcf.super] if kcf.super else []) + kcf.ifaces: need_class('L' + p + ';')
        if '$' in k[1:-1]: need_class(outer_of(k))
        for p in ([kcf.super] if kcf.super else []) + kcf.ifaces:
            pass

    # ---- emit ----
    def ctor_body(c):
        cf = sdkcls(c)
        sup = 'L' + cf.super + ';' if cf.super else None
        if not sup or sup == 'Ljava/lang/Object;' or sup == 'Ljava/lang/Enum;' or sup in gen and sup not in atl:
            return '\t\tsuper();\n' if sup else ''
        if sup in atl:
            scf = sdkcls(sup)
            acc_ok = {n + d for a, n, d, _ in (scf.methods if scf else []) if n == '<init>' and a & (ACC_PUBLIC | ACC_PROTECTED)}
            ctors = sorted([s for s in atl[sup][2] if s.startswith('<init>(') and (not acc_ok or s in acc_ok)], key=len)
            if not ctors:
                ctors = sorted([s for s in atl[sup][2] if s.startswith('<init>(')], key=len)
            if not ctors or ctors[0] == '<init>()V':
                return ''
            ps, _ = split_desc(ctors[0][len('<init>'):])
            return '\t\tsuper(' + ', '.join(default_arg(p) for p in ps) + ');\n'
        # java.* super
        return ''

    def is_nonstatic_inner(c):
        cf = sdkcls(c)
        fl = cf.inner_flags.get(c[1:-1])
        return '$' in c[1:-1] and fl is not None and not fl & ACC_STATIC and not cf.access & ACC_INTERFACE

    def clashes(c, n, dsc):
        params = n + dsc[:dsc.index(')') + 1]
        k = atl.get(c, (None,))[0]
        while k and k in atl:
            for sig in atl[k][2]:
                if sig.startswith(params) and sig != n + dsc:
                    return True
            k = atl[k][0]
        return False

    def emit_member_lines(c, iface, existing, nonstatic_target=False):
        out = []
        cf = sdkcls(c)
        for acc, n, dsc, const in sorted(gen[c]['fields']):
            if acc & ACC_ENUM and not existing: continue
            if existing and nonstatic_target and acc & ACC_STATIC: continue
            mods = ' '.join(['public'] + (['static'] if acc & ACC_STATIC else []) + (['final'] if acc & ACC_FINAL and const is not None else []))
            t = jtype(dsc)
            if const is not None:
                if isinstance(const, str):
                    val = '"' + const.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n') + '"'
                elif dsc == 'J': val = f'{const}L'
                elif dsc == 'F': val = 'Float.NaN' if const != const else (f'{const}f' if abs(const) != float('inf') else ('Float.POSITIVE_INFINITY' if const > 0 else 'Float.NEGATIVE_INFINITY'))
                elif dsc == 'D': val = 'Double.NaN' if const != const else (repr(const) if abs(const) != float('inf') else ('Double.POSITIVE_INFINITY' if const > 0 else 'Double.NEGATIVE_INFINITY'))
                elif dsc == 'Z': val = 'true' if const else 'false'
                elif dsc == 'C': val = f'(char) {const}'
                elif dsc in ('B', 'S'): val = f'({PRIM[dsc]}) {const}'
                else: val = str(const)
                out.append(f'\t{mods} {t} {n} = {val};')
            else:
                out.append(f'\t{mods} {t} {n};')
        for acc, n, dsc in sorted(gen[c]['methods']):
            ps, r = split_desc(dsc)
            if n == '<clinit>': continue
            if n == '<init>':
                if is_nonstatic_inner(c) and ps: ps = ps[1:]
                if cf.access & ACC_ENUM: continue
                thr = cf.throws.get((n, dsc))
                body = ctor_body(c)
                args = ', '.join(f'{jtype(p)} a{k}' for k, p in enumerate(ps))
                out.append(f'\tpublic {simple(c)}({args}) {{\n{body}\t}}')
                continue
            args = ', '.join(f'{jtype(p)} a{k}' for k, p in enumerate(ps))
            if n in ('values', 'valueOf') and cf.access & ACC_ENUM: continue
            acc &= ~ACC_ABSTRACT
            if existing and nonstatic_target and acc & ACC_STATIC: continue
            if (c, n + dsc) in SKIP: continue
            if existing and clashes(c, n, dsc): continue
            mods = modifiers(acc, iface)
            if iface:
                mods = (['public', 'static'] if acc & ACC_STATIC else ['default'])
            thr = [t for t in cf.throws.get((n, dsc), []) if 'L' + t + ';' in atl or 'L' + t + ';' in gen or not t.startswith('android/')]
            thr = ' throws ' + ', '.join(jtype('L' + t + ';') for t in thr) if thr else ''
            dv = default_ret(r)
            if r == c and not acc & ACC_STATIC and not iface:
                dv = 'this'
            elif dv == 'null' and r in gen and r not in atl and n in ('build', 'create', 'getInstance', 'from', 'of'):
                rcf = sdkcls(r)
                if rcf and not rcf.access & (ACC_INTERFACE | ACC_ABSTRACT | ACC_ENUM) and (not is_nonstatic_inner(r)):
                    dv = f'new {jtype(r)}()'
            body = f'\t\treturn {dv};\n' if dv is not None else ''
            out.append(f'\t{" ".join(mods)} {jtype(r)} {n}({args}){thr} {{\n{body}\t}}')
        return out

    def header(c, nested):
        cf = sdkcls(c)
        iface = bool(cf.access & ACC_INTERFACE)
        mods = ['public']
        if nested and not is_nonstatic_inner(c) and not iface: mods.append('static')
        if cf.access & ACC_ABSTRACT and not iface: mods.append('abstract')
        kind = 'interface' if iface else 'class'
        if cf.access & ACC_ENUM:
            consts = [n for a, n, d, _ in cf.fields if a & ACC_ENUM]
            if nested: mods = ['public', 'static']
            return f'{" ".join(mods)} enum {simple(c)} {{ ' + ', '.join(consts) + ';', False, True
        ext = ''
        if not iface and cf.super and cf.super != 'java/lang/Object' and not cf.super.startswith('java/lang/Enum'):
            ext += ' extends ' + jtype('L' + cf.super + ';')
        ifs = [jtype('L' + i + ';') for i in cf.ifaces]
        if ifs:
            ext += (' extends ' if iface else ' implements ') + ', '.join(ifs)
        return f'{" ".join(mods)} {kind} {simple(c)}{ext} {{', iface, False

    def ensure_default_ctor(c):
        cf = sdkcls(c)
        if cf.access & (ACC_INTERFACE | ACC_ENUM): return
        gen[c]['methods'].add((ACC_PUBLIC, '<init>', '()V'))

    children = defaultdict(list)
    for c in gen:
        if c not in atl and '$' in c[1:-1]:
            parent = 'L' + c[1:-1].rsplit('$', 1)[0] + ';'
            children[parent].append(c)

    def render_new(c, depth):
        ensure_default_ctor(c)
        h, iface, _ = header(c, depth > 0)
        ind = '\t' * depth
        lines = [ind + h]
        for l in emit_member_lines(c, iface, False):
            lines += [ind + x for x in l.split('\n')]
        for k in sorted(children[c]):
            lines += render_new(k, depth + 1)
        lines.append(ind + '}')
        return lines

    new_files, injections = {}, defaultdict(list)
    for c in sorted(gen):
        if '$' in c[1:-1]:
            continue
        if c in atl:
            continue
        pkg = c[1:-1].rsplit('/', 1)[0].replace('/', '.')
        new_files[c[1:-1] + '.java'] = f'package {pkg};\n\n' + '\n'.join(render_new(c, 0)) + '\n'

    # existing classes (top-level or nested) that get new members or new nested classes
    for c in sorted(set(gen) | set(children)):
        if c not in atl: continue
        gen[c]
        cf = sdkcls(c)
        iface = bool(cf.access & ACC_INTERFACE)
        nonstatic = False
        if '$' in c[1:-1] and not iface:
            top = os.path.join(src, c[1:-1].split('$')[0] + '.java')
            if os.path.exists(top):
                mm = re.search(r'^([^\n{;]*)\bclass\s+' + re.escape(simple(c)) + r'\b', open(top).read(), re.M)
                nonstatic = bool(mm) and 'static' not in mm.group(1)
        body = emit_member_lines(c, iface, True, nonstatic_target=nonstatic)
        for k in sorted(children[c]):
            body += ['\n'.join(render_new(k, 1))]
        if body:
            injections[c] = body

    report = []
    if dry:
        for f in sorted(new_files): report.append('NEW ' + f)
        for c in sorted(injections): report.append(f'INJECT {c} {len(injections[c])}')
        print('\n'.join(report))
        return

    srclist = []
    for rel, text in new_files.items():
        p = os.path.join(src, rel)
        if os.path.exists(p):
            print('skip existing file', rel); continue
        os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, 'w').write('// Generated by Peel genstubs.py: default-valued stubs, no behaviour.\n' + text)
        srclist.append(rel)

    failed = []
    for c, body in injections.items():
        name = c[1:-1]
        top = name.split('$')[0]
        path = os.path.join(src, top + '.java')
        if not os.path.exists(path):
            failed.append(c); continue
        s = open(path).read()
        # find the body of the (nested) class
        start = 0
        ok = True
        kind = None
        for part in name.split('/')[-1].split('$'):
            m = re.compile(r'\b(class|interface|enum)\s+' + re.escape(part) + r'\b[^{;]*\{').search(s, start)
            if not m: ok = False; break
            start = m.end(); kind = m.group(1)
        if not ok:
            failed.append(c); continue
        depth, i = 1, start
        while depth:
            ch = s[i]
            if ch == '{': depth += 1
            elif ch == '}': depth -= 1
            elif ch == '"':
                i += 1
                while s[i] != '"':
                    i += 2 if s[i] == '\\' else 1
            elif ch == "'":
                i += 1
                while s[i] != "'":
                    i += 2 if s[i] == '\\' else 1
            elif s.startswith('//', i):
                i = s.index('\n', i)
            elif s.startswith('/*', i):
                i = s.index('*/', i) + 1
            i += 1
        end = i - 1
        nest = name.count('$')
        sn = name.split('/')[-1].split('$')[-1]
        if any(l.lstrip().startswith(f'public {sn}(') for l in body) and '<init>()V' in atl[c][2] \
                and not re.search(r'\b' + re.escape(sn) + r'\s*\(\s*\)\s*(throws[^{]*)?\{', s[start:end]) \
                and not any(l.lstrip().startswith(f'public {sn}() ') for l in body):
            body = body + [f'\tpublic {sn}() {{\n\t}}']
        if kind == 'enum':
            selft = jtype(c)
            consts = [l.split()[-1].rstrip(';') for l in body if l.strip() == f'public static {selft} ' + l.split()[-1]]
            body = [l for l in body if l.split()[-1].rstrip(';') not in consts or not l.strip().startswith(f'public static {selft} ')]
            inner = s[start:end]
            add = ''.join(f' {k},' for k in consts)
            if body and ';' not in inner:
                s = s[:end] + '\n;\n' + s[end:]
            s = s[:start] + add + s[start:]
            end += len(add) + (3 if body and ';' not in inner else 0)
            if not body:
                open(path, 'w').write(s); continue
        ind = '\t' * nest
        block = '\n'.join(ind + l.replace('\n', '\n' + ind) for l in body)
        s = s[:end] + '\n' + ind + '// Generated by Peel genstubs.py\n' + block + '\n' + ('\t' * nest) + s[end:]
        open(path, 'w').write(s)

    mb = os.path.join(src, 'meson.build')
    m = open(mb).read()
    idx = m.index('\n]\n')
    m = m[:idx] + ''.join(f"\n\t'{r}'," for r in sorted(srclist)) + m[idx:]
    open(mb, 'w').write(m)
    print(f'new files: {len(srclist)}, injected classes: {len(injections) - len(failed)}, failed injections: {len(failed)}')
    for c in failed: print('  FAILED', c)


main()
