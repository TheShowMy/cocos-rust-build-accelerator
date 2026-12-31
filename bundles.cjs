'use strict';

// Each atlas asks Creator for the same sorted list with a few changes. Keep
// ordered candidates only while packing. Membership always comes from the
// current Set. A new ID not seen here forces the original getter.
exports.install = function ({ find, replace, temporary, log }) {
    const proto = find('Bundle')?.prototype;
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'assets');
    const add = proto?.addAssetWithUuid;
    if (!desc?.get || !desc.configurable || typeof add !== 'function') return;
    const views = new WeakMap();
    const restoreAdd = replace(proto, 'addAssetWithUuid', function (id) {
        const value = add.apply(this, arguments);
        const list = views.get(this._assets);
        if (list && typeof id === 'string') {
            let lo = 0, hi = list.length;
            while (lo < hi) {
                const mid = (lo+hi) >>> 1;
                if (list[mid] < id) lo = mid+1;
                else hi = mid;
            }
            if (list[lo] !== id) list.splice(lo, 0, id);
        }
        return value;
    });
    let hits = 0;
    function read() {
        const set = this._assets;
        if (!(set instanceof Set) || set.size < 256) return desc.get.call(this);
        const list = views.get(set);
        if (list) {
            const live = list.filter(id => set.has(id));
            if (live.length === set.size) {
                hits++;
                return live;
            }
        }
        const raw = desc.get.call(this);
        if (Array.isArray(raw) && raw.length === set.size && raw.every((id,i) =>
            typeof id === 'string' && (i === 0 || raw[i-1] < id))) views.set(set, raw.slice());
        return raw;
    }
    const release = temporary(() => {
        restoreAdd();
        if (Object.getOwnPropertyDescriptor(proto,'assets')?.get === read) Object.defineProperty(proto, 'assets', desc);
        if (hits) log('图集分包列表命中 ' + hits);
    });
    Object.defineProperty(proto, 'assets', { ...desc, get:read });
    return release;
};
