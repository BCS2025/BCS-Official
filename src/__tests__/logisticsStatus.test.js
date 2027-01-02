import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
    LOGISTICS_MILESTONE_CODES, LOGISTICS_MILESTONE_LABELS, describeLogisticsStatus, isEarlierMilestone, logisticsFamily, logisticsMilestone,
} from '../lib/logisticsStatus.js';

// 綠界「物流貨態代碼表」中，本站使用的物流商會收到的代碼（代碼 → 物流商訊息）。
// 用官方的說明文字核對對照表：每個代碼都要落在意思相符的里程碑，退件與異常不可被當成已送達。
const OFFICIAL = {
    UNIMARTC2C: {
        300: ['created', '訂單處理中(綠界已收到訂單資料)'],
        2068: ['shipped', '賣家已到門市寄件'],
        2030: ['shipped', '物流中心驗收成功'],
        2041: ['shipped', '物流中心理貨中'],
        2043: ['shipped', '門市指定時間不配送，後續配送中'],
        2058: ['shipped', '天候不佳，後續配送中'],
        2073: ['arrived', '包裹配達取件門市'],
        2098: ['arrived', '包裹重新配達取件門市'],
        2067: ['delivered', '買家已到店取貨'],
        2042: [null, '包裹遺失，進入賠償程序'],
        2070: [null, '賣家已取退回包裹'],
        2072: [null, '包裹已退至原寄件門市'],
        2074: [null, '買家未取包裹，將退回物流中心'],
        2099: [null, '包裹重新配達寄件門市'],
        2104: [null, '門市關轉，請重選門市'],
        7013: [null, '訂單超過驗收期限（賣家未出貨）'],
        9999: [null, '訂單取消'],
    },
    FAMIC2C: {
        300: ['created', '訂單處理中(綠界已收到訂單資料)'],
        310: ['created', '訂單上傳物流中'],
        3032: ['shipped', '賣家已到門市寄件'],
        3024: ['shipped', '物流中心驗收成功'],
        3018: ['arrived', '包裹配達取件門市'],
        3029: ['arrived', '包裹已配達指定取件門市'],
        3022: ['delivered', '買家已到店取貨'],
        3019: [null, '包裹已退至原寄件門市'],
        3020: [null, '買家未取包裹，將退回物流中心'],
        3023: [null, '賣家已取退回包裹'],
        3025: [null, '買家未取包裹，已退回物流中心'],
        3031: [null, '包裹已退至指定寄件門市'],
        4001: [null, '買家已到門市寄件'],
    },
    HILIFEC2C: {
        2001: ['created', '訂單傳送超商成功'],
        2024: ['created', '訂單傳送超商成功'],
        311: ['created', '訂單傳送物流成功'],
        2030: ['shipped', '物流中心驗收成功'],
        2063: ['arrived', '包裹配達取件門市'],
        2067: ['delivered', '買家已到店取貨'],
        325: [null, '退貨訂單處理中(綠界已收到訂單資料)'],
        2065: [null, '買家未取包裹，將退回物流中心'],
        5008: [null, '退貨配完'],
    },
    OKMARTC2C: { 3032: ['shipped', '賣家已到門市寄件'], 2073: ['arrived', '包裹配達取件門市'], 3022: ['delivered', '買家已到店取貨'], 7255: [null, '包裹退至物流中心'] },
    TCAT: {
        300: ['created', '訂單處理中(綠界已收到訂單資料)'],
        3001: ['shipped', '轉運中(即集貨)'],
        3006: ['inTransit', '配送中'],
        3120: ['inTransit', '預備配送中'],
        3003: ['delivered', '配完'],
        325: [null, '退貨訂單處理中'],
        3002: [null, '不在家'],
        3016: [null, '配完狀態刪除'],
        3117: [null, '拒收(調查處理中)'],
        5004: [null, '一般單退回'],
        5008: [null, '退貨配完'],
    },
    POST: {
        300: ['created', '訂單處理中(綠界已收到訂單資料)'],
        320: ['created', '郵局已確認資料，可列印'],
        3301: ['shipped', '交寄郵件'],
        3313: ['inTransit', '郵局貨件運轉中'],
        3312: ['inTransit', '貨件投遞中'],
        3308: ['delivered', '投遞成功'],
        3309: ['delivered', '投遞成功(收受人領取)'],
        3303: [null, '投遞不成功'],
        3305: [null, '拒收'],
        3310: [null, '已退回寄件人'],
        7302: [null, '郵件遺失'],
    },
};
const CASES = Object.entries(OFFICIAL).flatMap(([subType, codes]) =>
    Object.entries(codes).map(([code, [milestone, text]]) => [subType, code, text, milestone]));

/** 只取出 GAS 腳本裡的物流對照表來執行 */
function loadGasMapping() {
    const source = fs.readFileSync(path.join(process.cwd(), 'google_script_v2.js'), 'utf8');
    const context = vm.createContext({ console });
    vm.runInContext(`${source}\n;globalThis.__gas = { classifyLogisticsStatus, codes: LOGISTICS_MILESTONE_CODES, labels: LOGISTICS_MILESTONE_LABELS };`, context);
    return context.__gas;
}

describe('物流狀態對照', () => {
    it.each(CASES)('%s %s「%s」→ %s', (subType, code, _text, milestone) => {
        expect(logisticsMilestone(subType, code)).toBe(milestone);
        expect(logisticsMilestone(subType, Number(code))).toBe(milestone);
    });

    it('同一個代碼不會同時屬於兩個里程碑，每個里程碑都有名稱', () => {
        for (const [family, milestones] of Object.entries(LOGISTICS_MILESTONE_CODES)) {
            const codes = Object.values(milestones).flat();
            expect(new Set(codes).size, family).toBe(codes.length);
            expect(Object.keys(LOGISTICS_MILESTONE_LABELS[family]), family).toEqual(Object.keys(milestones));
        }
    });

    it.each([[undefined], [null], [''], ['pickup'], ['UNIMART'], ['__proto__'], ['constructor'], [{}]])('不使用的物流類型 %j → 沒有進度', (subType) => {
        expect(logisticsFamily(subType)).toBeNull();
        expect(logisticsMilestone(subType, '300')).toBeNull();
    });

    it.each([[undefined], [null], [''], ['constructor'], ['1'], ['901'], ['30003']])('不存在的代碼 %j → 沒有進度', (code) => {
        for (const subType of Object.keys(OFFICIAL)) expect(logisticsMilestone(subType, code), subType).toBeNull();
    });

    it('進度先後：只有兩個狀態都在正常流程內才比較', () => {
        expect(isEarlierMilestone('UNIMARTC2C', '2068', '2073')).toBe(true);   // 已寄件 vs 目前到店待取
        expect(isEarlierMilestone('UNIMARTC2C', '300', '2067')).toBe(true);
        expect(isEarlierMilestone('POST', '3301', '3313')).toBe(true);
        expect(isEarlierMilestone('UNIMARTC2C', '2073', '2068')).toBe(false);  // 往前進
        expect(isEarlierMilestone('UNIMARTC2C', '2030', '2068')).toBe(false);  // 同一個里程碑
        expect(isEarlierMilestone('UNIMARTC2C', '2073', '2074')).toBe(false);  // 目前是異常狀態：二次進店照常更新
        expect(isEarlierMilestone('UNIMARTC2C', '2074', '2073')).toBe(false);  // 新的是異常狀態
        expect(isEarlierMilestone('UNIMARTC2C', '2068', null)).toBe(false);
        expect(isEarlierMilestone(null, '2068', '2073')).toBe(false);
    });

    it('只有代碼時的說明文字', () => {
        expect(describeLogisticsStatus('FAMIC2C', '3018')).toBe('到店待取');
        expect(describeLogisticsStatus('TCAT', '3003')).toBe('已送達');
        expect(describeLogisticsStatus('UNIMARTC2C', '2074')).toContain('2074');
    });
});

describe('GAS 通知腳本與官網使用同一份對照', () => {
    const gas = loadGasMapping();

    it('代碼與名稱完全相同', () => {
        expect(JSON.parse(JSON.stringify(gas.codes))).toEqual(LOGISTICS_MILESTONE_CODES);
        expect(JSON.parse(JSON.stringify(gas.labels))).toEqual(LOGISTICS_MILESTONE_LABELS);
    });

    it.each(CASES)('%s %s「%s」→ %s', (subType, code, _text, milestone) => {
        const result = gas.classifyLogisticsStatus(subType, code);
        expect(result.key).toBe(milestone ?? 'unknown');
        expect(result.emoji).toBeTruthy();
        if (milestone) expect(result.label).toBe(describeLogisticsStatus(subType, code));
        else expect(result.label).toContain(code);
    });

    it.each([[undefined], ['__proto__'], ['constructor'], [{}]])('物流類型 %j 不會出錯', (subType) => {
        expect(gas.classifyLogisticsStatus(subType, '300').key).toBe('unknown');
    });
});
