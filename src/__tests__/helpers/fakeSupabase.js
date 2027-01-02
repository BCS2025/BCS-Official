/** LIKE 樣式：% 與 PostgREST 的 * 代表任意長度、_ 代表一個字，反斜線後面的符號當成一般文字 */
function likeTest(pattern) {
    const text = String(pattern);
    let source = '';
    for (let i = 0; i < text.length; i += 1) {
        if (text[i] === '%' || text[i] === '*') source += '[\\s\\S]*';
        else if (text[i] === '_') source += '[\\s\\S]';
        else {
            if (text[i] === '\\' && i + 1 < text.length) i += 1;
            source += text[i].replace(/[.*+?^${}()|[\]\\/]/, '\\$&');
        }
    }
    const regex = new RegExp(`^${source}$`);
    return value => value != null && regex.test(String(value));
}

/**
 * 測試用的記憶體版 Supabase client（只實作金流後端用到的查詢語法）。
 * 與真正的資料庫一樣，只回傳 select 列出的欄位：程式用到卻忘了選的欄位會是 undefined，測試才抓得到。
 *
 *   const db = createFakeSupabase({ tables: { orders: [ {...} ] }, rpc: { validate_coupon: () => ({ valid: false }) } });
 *   db.tables.orders            → 目前的資料列（測試可直接檢查或修改）
 *   db.failNext('orders', 'update', { message: 'boom' })  → 讓下一次該操作回傳 error（資料沒有被改動）
 *   db.loseAckNext('orders', 'update')  → 下一次該操作「其實有寫入」，但回應途中斷線、回傳 error
 *   db.onUpdate('orders', fn)   → 每次 update 套用前呼叫 fn(rows)，用來模擬「同時間別的請求先改了資料」
 *
 * 支援：from().select().eq().is().in().gte().like().limit().maybeSingle()／直接 await
 *       （order()、abortSignal() 可以呼叫但沒有作用，讓前台的 service 也能接上同一個假資料庫）
 *       from().update(patch).eq()….select()、from().insert([rows])、from().delete().eq()….select()
 *       rpc(name, args)
 */
export function createFakeSupabase({ tables = {}, rpc = {} } = {}) {
    const store = {};
    for (const [name, rows] of Object.entries(tables)) store[name] = rows.map(row => ({ ...row }));
    const failures = [];
    const lostAcks = [];
    const updateHooks = {};
    const log = [];
    let sequence = 0;

    const read = (row, column) => {
        const json = /^(\w+)->>(\w+)$/.exec(column);
        if (json) {
            const value = row[json[1]]?.[json[2]];
            return value == null ? null : String(value);
        }
        return row[column];
    };

    /** 只留下 select 列出的欄位；沒指定或 '*' 就回傳整列 */
    const project = (row, columns) => {
        if (typeof columns !== 'string' || columns.trim() === '*') return { ...row };
        return Object.fromEntries(columns.split(',').map(name => name.trim()).filter(Boolean).map(name => [name, row[name] ?? null]));
    };

    const take = (queue, table, op) => {
        const index = queue.findIndex(f => f.table === table && f.op === op);
        return index === -1 ? null : queue.splice(index, 1)[0].error;
    };
    const takeFailure = (table, op) => take(failures, table, op);

    class Query {
        constructor(table) {
            this.table = table;
            this.op = 'select';
            this.filters = [];
            this.max = null;
            this.returning = false;
            this.columns = null;
        }

        select(columns) {
            this.columns = columns;
            if (this.op !== 'select') this.returning = true;
            return this;
        }

        update(patch) { this.op = 'update'; this.patch = patch; return this; }

        insert(rows) { this.op = 'insert'; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }

        delete() { this.op = 'delete'; return this; }

        // 與 PostgREST 相同：eq 比不到 null，要用 is
        eq(column, value) { this.filters.push(row => value !== null && read(row, column) === value); return this; }

        is(column, value) { this.filters.push(row => (read(row, column) ?? null) === value); return this; }

        in(column, values) { this.filters.push(row => values.includes(read(row, column))); return this; }

        gte(column, value) { this.filters.push(row => read(row, column) != null && read(row, column) >= value); return this; }

        like(column, pattern) {
            const test = likeTest(pattern);
            this.filters.push(row => test(read(row, column)));
            return this;
        }

        limit(count) { this.max = count; return this; }

        order() { return this; }

        abortSignal() { return this; }

        async run() {
            const result = await this.apply();
            const lost = take(lostAcks, this.table, this.op);
            return lost ? { data: null, error: lost } : result;
        }

        async apply() {
            log.push({ table: this.table, op: this.op });
            const error = takeFailure(this.table, this.op);
            if (error) return { data: null, error };

            const rows = store[this.table] || (store[this.table] = []);
            const matches = row => this.filters.every(test => test(row));

            if (this.op === 'insert') {
                for (const row of this.rows) {
                    sequence += 1;
                    rows.push({ id: row.id ?? `generated-${sequence}`, ...row });
                }
                return { data: null, error: null };
            }
            if (this.op === 'update') {
                if (updateHooks[this.table]) updateHooks[this.table](rows);
                const hit = rows.filter(matches);
                for (const row of hit) Object.assign(row, this.patch);
                return { data: this.returning ? hit.map(row => project(row, this.columns)) : null, error: null };
            }
            if (this.op === 'delete') {
                const removed = rows.filter(matches);
                store[this.table] = rows.filter(row => !removed.includes(row));
                return { data: this.returning ? removed.map(row => project(row, this.columns)) : null, error: null };
            }
            let found = rows.filter(matches).map(row => project(row, this.columns));
            if (this.max != null) found = found.slice(0, this.max);
            return { data: found, error: null };
        }

        async maybeSingle() {
            const { data, error } = await this.run();
            if (error) return { data: null, error };
            if (data.length > 1) return { data: null, error: { message: 'multiple rows returned' } };
            return { data: data[0] ?? null, error: null };
        }

        then(resolve, reject) { return this.run().then(resolve, reject); }
    }

    return {
        tables: store,
        log,
        from: table => new Query(table),
        rpc: async (name, args) => {
            log.push({ rpc: name });
            const error = takeFailure(name, 'rpc');
            if (error) return { data: null, error };
            if (!rpc[name]) return { data: null, error: { message: `rpc ${name} not mocked` } };
            return { data: await rpc[name](args), error: null };
        },
        failNext(table, op, error = { message: 'simulated database error' }) { failures.push({ table, op, error }); },
        loseAckNext(table, op, error = { message: 'connection reset' }) { lostAcks.push({ table, op, error }); },
        onUpdate(table, hook) { updateHooks[table] = hook; },
    };
}

/** 模擬 Vercel 的 res 物件，記錄狀態碼、標頭與回應內容 */
export function createFakeResponse() {
    const res = {
        statusCode: 200,
        headers: {},
        body: undefined,
        status(code) { res.statusCode = code; return res; },
        setHeader(name, value) { res.headers[name.toLowerCase()] = value; return res; },
        json(payload) { res.body = payload; return res; },
        send(payload) { res.body = payload; return res; },
    };
    return res;
}
