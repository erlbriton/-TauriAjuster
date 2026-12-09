// src/table-editor/copy-ops.ts
// Операции массового копирования значений между Базой и Контроллером.

import '../css/copy-busy.css';
import { updateMismatchClass, baseControllerMismatch } from './controller-write.js';
import { planControllerWrite } from '../ini-manager/tree-core.js';
import { writeRegistersFC16, readHoldingRegistersFC03 } from '../serial/serial-actions.js';
import { getTableEditorState } from '../ini-manager/table-editor.js';

const INTER_WRITE_DELAY_MS = 50;
const FC16_RETRY_DELAY_MS = 150;
const MAX_FC16_RETRIES = 2;

async function sleepMs(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeFC16WithRetry(
    slaveAddr: number,
    startReg: number,
    words: number[],
): Promise<boolean> {
    const firstOk = await writeRegistersFC16(slaveAddr, startReg, words);
    if (firstOk) {
        await sleepMs(INTER_WRITE_DELAY_MS);
        return true;
    }

    for (let attempt = 1; attempt <= MAX_FC16_RETRIES; attempt++) {
        console.warn(
            `[BASE→CONTROLLER] Повтор ${attempt}/${MAX_FC16_RETRIES} FC16 после сбоя: reg=0x${startReg.toString(16)}, words=${words.length}`,
        );
        await sleepMs(FC16_RETRY_DELAY_MS);
        const retryOk = await writeRegistersFC16(slaveAddr, startReg, words);
        if (retryOk) {
            await sleepMs(INTER_WRITE_DELAY_MS);
            return true;
        }
    }

    return false;
}

/**
 * Копирует значения Контроллера (колонки 6,7) в Базу (колонки 4,5)
 * для всех строк таблицы — только в памяти браузера.
 * Возвращает количество обработанных строк.
 */
export function copyControllerToBase(): number {
    const rows = Array.from(
        document.querySelectorAll<HTMLTableRowElement>('#grid-data-rows tr'),
    );
    let copied = 0;

    for (const tr of rows) {
        const tds = tr.querySelectorAll('td');
        if (tds.length < 8) continue;

        const baseHex = tds[4];
        const basePhys = tds[5];
        const ctrlHex = tds[6];
        const ctrlPhys = tds[7];
        if (!baseHex || !basePhys || !ctrlHex || !ctrlPhys) continue;

        // Не копируем пустые и прочерки — там нет живого значения
        const ctrlHexText = (ctrlHex.textContent || '').trim();
        if (!ctrlHexText || ctrlHexText === '—') continue;

        // Переписываем содержимое ячеек Контроллера в Базу
        baseHex.innerHTML = ctrlHex.innerHTML;
        basePhys.innerHTML = ctrlPhys.innerHTML;

        // Синхронизируем parts[hexIndex], чтобы saveIniChanges увидел изменение
        let parts: string[] = [];
        try {
            parts = JSON.parse(tr.dataset.parts || '[]');
        } catch {
            parts = [];
        }

        const hexIndex = parseInt(tr.getAttribute('data-hex-index') || '-1', 10);
        const dataType = (tr.getAttribute('data-type') || '').toUpperCase();

        if (hexIndex >= 0 && hexIndex < parts.length) {
            if (dataType === 'TPRMLIST') {
                const physText = (basePhys.textContent || '').trim();
                for (const p of parts) {
                    const part = (p || '').trim();
                    if (part.includes('#')) {
                        const [h, t] = part.split('#');
                        if (h && t && t.trim() === physText) {
                            parts[hexIndex] = h.trim();
                            break;
                        }
                    }
                }
            } else {
                const newHexText = (baseHex.textContent || '').trim();
                if (newHexText && newHexText !== '—') {
                    const existingPart = (parts[hexIndex] || '').trim();
                    const normalizedHex = newHexText.startsWith('x') || newHexText.startsWith('X')
                        ? 'x' + newHexText.slice(1)
                        : existingPart.startsWith('x')
                            ? 'x' + newHexText
                            : newHexText;
                    parts[hexIndex] = normalizedHex;
                }
            }
            tr.dataset.parts = JSON.stringify(parts);
        }

        // Пересчитываем подсветку расхождения (после копирования — совпадает, станет чёрной)
        updateMismatchClass(tr, dataType);

        copied++;
    }

    return copied;
}

// ─────────────────────────────────────────────
// База → Контроллер (запись по Modbus + обновление через #refresh-btn)
// ─────────────────────────────────────────────

const MAX_FC16_REGISTERS = 123;
const GAP_FILL_WORD = 0xFFFF;

interface PlannedRowItem {
    tr: HTMLTableRowElement;
    reg: number;
    dataType: string;
    baseText: string;
    hexIndex: number;
    plan: ReturnType<typeof planControllerWrite>;
}

function buildRowPlanItem(tr: HTMLTableRowElement): PlannedRowItem | null {
    const regStr = tr.getAttribute('data-reg') || '';
    const reg = parseInt(regStr, 16);
    if (!regStr || isNaN(reg)) return null;

    const dataType = (tr.getAttribute('data-type') || '').toUpperCase();
    const sub = tr.getAttribute('data-sub') || '';
    const tds = tr.querySelectorAll('td');

    let parts: string[] = [];
    try { parts = JSON.parse(tr.dataset.parts || '[]'); } catch { parts = []; }

    let scale = 1.0;
    if (parts.length > 6 && parts[6]) {
        const parsedScale = parseFloat(parts[6].replace(',', '.'));
        if (!isNaN(parsedScale) && parsedScale !== 0) scale = parsedScale;
    }

    let bytePos: '' | 'L' | 'H' = '';
    if (dataType === 'TBYTE' || dataType === 'TPRMLIST') {
        bytePos = (sub || '').toUpperCase() as 'L' | 'H';
    }

    const baseText = (tds[4]?.textContent || '').trim();
    let valueStr = '';
    let editType: 'hex' | 'phys' = 'hex';

    if (dataType === 'TPRMLIST') {
        let found = '';
        for (const p of parts) {
            const part = (p || '').trim();
            if (part.includes('#')) {
                const [h, t] = part.split('#');
                if (h && t && t.trim() === baseText) { found = h.trim(); break; }
            }
        }
        if (!found) return null;
        valueStr = found;
    } else if (dataType === 'TBIT') {
        valueStr = baseText;
        editType = 'phys';
    } else {
        valueStr = baseText;
    }

    const plan = planControllerWrite(dataType, editType, valueStr, scale, sub, bytePos);
    if (!plan.ok) return null;

    const hexIndex = parseInt(tr.getAttribute('data-hex-index') || '-1', 10);
    return { tr, reg, dataType, baseText, hexIndex, plan };
}

/**
 * Копирует в Контроллер все параметры с валидным адресом регистра (без фильтрации по совпадению),
 * заполняя разрывы значением 0xFFFF и отправляя пачками по <= 123 регистра через FC16.
 * После завершения записи выдерживает паузу и кликает по #refresh-btn.
 */
export async function copyBaseToController(): Promise<void> {
    const stateObj = getTableEditorState();
    const slaveAddr = stateObj?.slaveAddress ?? 0x01;

    const rows = Array.from(
        document.querySelectorAll<HTMLTableRowElement>('#grid-data-rows tr'),
    );

    const items: PlannedRowItem[] = [];
    for (const tr of rows) {
        const item = buildRowPlanItem(tr);
        if (item) items.push(item);
    }

    if (items.length === 0) {
        console.log('[BASE→CONTROLLER] Нет параметров с валидным регистром для записи.');
        return;
    }

    // Собираем карту адрес_регистра -> 16-битное слово (разрывы заполним 0xFFFF при сборке блока)
    const regWordMap = new Map<number, number>();
    let minReg = Infinity;
    let maxReg = -Infinity;

    for (const item of items) {
        const p = item.plan;
        if (!p.ok) continue;

        if (p.kind === 'words') {
            for (let i = 0; i < p.words.length; i++) {
                const addr = item.reg + i;
                regWordMap.set(addr, p.words[i] & 0xFFFF);
                if (addr < minReg) minReg = addr;
                if (addr > maxReg) maxReg = addr;
            }
        } else if (p.kind === 'byte') {
            const currentWord = regWordMap.get(item.reg) ?? 0x0000;
            const highByte = (currentWord >> 8) & 0xFF;
            const lowByte = currentWord & 0xFF;
            const nextWord = p.bytePos === 'H'
                ? ((p.byteValue << 8) | lowByte) & 0xFFFF
                : ((highByte << 8) | p.byteValue) & 0xFFFF;
            regWordMap.set(item.reg, nextWord);
            if (item.reg < minReg) minReg = item.reg;
            if (item.reg > maxReg) maxReg = item.reg;
        } else if (p.kind === 'bit') {
            const currentWord = regWordMap.get(item.reg) ?? 0x0000;
            const bitMask = 1 << p.bitIndex;
            const nextWord = p.bitValue === 1
                ? (currentWord | bitMask) & 0xFFFF
                : (currentWord & ~bitMask) & 0xFFFF;
            regWordMap.set(item.reg, nextWord);
            if (item.reg < minReg) minReg = item.reg;
            if (item.reg > maxReg) maxReg = item.reg;
        }
    }

    if (regWordMap.size === 0 || !isFinite(minReg) || !isFinite(maxReg)) {
        console.log('[BASE→CONTROLLER] Нет слов для записи.');
        return;
    }

    const totalSpan = maxReg - minReg + 1;
    const flatWords: number[] = new Array<number>(totalSpan);
    for (let offset = 0; offset < totalSpan; offset++) {
        const addr = minReg + offset;
        flatWords[offset] = regWordMap.has(addr) ? (regWordMap.get(addr) as number) : GAP_FILL_WORD;
    }

    const chunks: Array<{ startReg: number; words: number[] }> = [];
    for (let offset = 0; offset < flatWords.length; offset += MAX_FC16_REGISTERS) {
        chunks.push({
            startReg: minReg + offset,
            words: flatWords.slice(offset, offset + MAX_FC16_REGISTERS),
        });
    }

    console.log(
        `[BASE→CONTROLLER] Параметров: ${items.length}, диапазон: 0x${minReg.toString(16)}..0x${maxReg.toString(16)} (${totalSpan} рег.), блоков FC16 (<= ${MAX_FC16_REGISTERS}): ${chunks.length}`,
    );

    const appStateRef = (window as unknown as {
        appState?: { isLoopRunning?: boolean };
    }).appState;

    const wasPolling = stateObj?.isPolling === true;
    if (wasPolling && stateObj) {
        stateObj.isPolling = false;
        const stopDeadline = Date.now() + 2000;
        while (appStateRef?.isLoopRunning && Date.now() < stopDeadline) {
            await sleepMs(20);
        }
    }

    let writtenChunks = 0;
    const REFRESH_DELAY_MS = 4000;

    const overlay = document.createElement('div');
    overlay.id = 'copy-busy-overlay';
    overlay.className = 'copy-busy-overlay';

    const spinner = document.createElement('div');
    spinner.className = 'copy-busy-spinner';

    const label = document.createElement('span');
    label.className = 'copy-busy-label';
    label.textContent = 'Идёт запись в контроллер...';

    overlay.appendChild(spinner);
    overlay.appendChild(label);
    document.body.appendChild(overlay);

    const removeOverlay = (): void => {
        overlay.remove();
    };

    try {
        // ─── ФАЗА 1: пакетная запись всех регистров (разрывы заполнены 0xFFFF) ─
        const t0 = Date.now();
        for (const chunk of chunks) {
            const ok = await writeFC16WithRetry(slaveAddr, chunk.startReg, chunk.words);
            if (ok) {
                writtenChunks++;
            } else {
                console.error(
                    `[BASE→CONTROLLER] Ошибка записи блока FC16: reg=0x${chunk.startReg.toString(16)}, count=${chunk.words.length}`,
                );
            }
        }
        console.log(
            `[BASE→CONTROLLER] Фаза 1 (пакетный FC16): блоков ${writtenChunks}/${chunks.length} за ${Date.now() - t0} мс`,
        );

        // ─── Пауза после записи и клик по «Обновить» ───────────────────────
        if (writtenChunks > 0) {
            console.log(
                `[BASE→CONTROLLER] Запись завершена (${writtenChunks} блок.), пауза ${REFRESH_DELAY_MS} мс перед кликом #refresh-btn`,
            );
            await sleepMs(REFRESH_DELAY_MS);

            removeOverlay();

            const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement | null;
            if (refreshBtn) {
                refreshBtn.click();
            } else {
                console.warn('[BASE→CONTROLLER] Кнопка #refresh-btn не найдена в DOM');
            }
        }
    } finally {
        removeOverlay();
        if (wasPolling && stateObj) {
            stateObj.isPolling = true;
        }
    }

    // КРИТИЧНО: перед диспатчем события request-polling-restart нужно
    // дождаться, когда старый readLoop полностью завершится и сбросит
    // isLoopRunning = false.
    if (wasPolling) {
        const waitForLoopStop = async (): Promise<void> => {
            const MAX_WAIT_MS = 4000;
            const STEP_MS = 50;
            let waited = 0;
            while (appStateRef?.isLoopRunning && waited < MAX_WAIT_MS) {
                await sleepMs(STEP_MS);
                waited += STEP_MS;
            }
            if (appStateRef?.isLoopRunning) {
                console.warn(
                    '[BASE→CONTROLLER] readLoop не завершился за 2 сек — ' +
                    'перезапуск может не сработать',
                );
            }
        };
        void waitForLoopStop().then(() => {
            window.dispatchEvent(new CustomEvent('app:request-polling-restart'));
        });
    }
}