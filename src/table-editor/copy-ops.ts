// src/table-editor/copy-ops.ts
// Операции массового копирования значений между Базой и Контроллером.

import { updateMismatchClass, baseControllerMismatch } from './controller-write.js';
import { planControllerWrite } from '../ini-manager/tree-core.js';
import { writeRegistersFC16, readHoldingRegistersFC03 } from '../serial/serial-actions.js';
import { getTableEditorState } from '../ini-manager/table-editor.js';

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

interface WrittenTarget {
    tr: HTMLTableRowElement;
    startReg: number;
    expectedWords: number[];
    dataType: string;
    baseText: string;
    hexIndex: number;
    kind: 'words' | 'byte' | 'bit';
    byteValue: number;
    bytePos: 'L' | 'H';
    bitValue: number;
}

/**
 * Записывает одно значение в контроллер.
 * Для byte/bit делает предварительное чтение слова, чтобы не затереть соседние биты/байты.
 */
async function writeOneTarget(
    tr: HTMLTableRowElement,
    slaveAddr: number,
): Promise<WrittenTarget | null> {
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

    const reg = parseInt(tr.getAttribute('data-reg') || '', 16);
    if (isNaN(reg)) return null;

    const hexIndex = parseInt(tr.getAttribute('data-hex-index') || '-1', 10);

    // ── WORDS: пишем без чтения ─────────────────────────────────────────────
    if (plan.kind === 'words') {
        await writeRegistersFC16(slaveAddr, reg, plan.words);
        return {
            tr, startReg: reg, expectedWords: plan.words, dataType,
            baseText, hexIndex, kind: 'words',
            byteValue: 0, bytePos: 'L', bitValue: 0,
        };
    }

    // ── BYTE: read-modify-write (соседний байт нельзя затирать) ─────────────
    if (plan.kind === 'byte') {
        const words = await readHoldingRegistersFC03(slaveAddr, reg, 1);
        if (!words) return null;
        const currentWord = words[0];
        const highByte = (currentWord >> 8) & 0xFF;
        const lowByte = currentWord & 0xFF;
        const newWord = plan.bytePos === 'H'
            ? ((plan.byteValue << 8) | lowByte) & 0xFFFF
            : ((highByte << 8) | plan.byteValue) & 0xFFFF;
        await writeRegistersFC16(slaveAddr, reg, [newWord]);
        return {
            tr, startReg: reg, expectedWords: [newWord], dataType,
            baseText, hexIndex, kind: 'byte',
            byteValue: plan.byteValue, bytePos: plan.bytePos, bitValue: 0,
        };
    }

    // ── BIT: read-modify-write (соседние биты нельзя затирать) ──────────────
    if (plan.kind === 'bit') {
        const words = await readHoldingRegistersFC03(slaveAddr, reg, 1);
        if (!words) return null;
        const currentWord = words[0];
        const bitMask = 1 << plan.bitIndex;
        const newWord = plan.bitValue === 1
            ? (currentWord | bitMask) & 0xFFFF
            : (currentWord & ~bitMask) & 0xFFFF;
        await writeRegistersFC16(slaveAddr, reg, [newWord]);
        return {
            tr, startReg: reg, expectedWords: [newWord], dataType,
            baseText, hexIndex, kind: 'bit',
            byteValue: 0, bytePos: 'L', bitValue: plan.bitValue,
        };
    }

    return null;
}

/**
 * Копирует в Контроллер только параметры, где База ≠ Контроллер.
 * После завершения записи выдерживает паузу 2000 мс и кликает по #refresh-btn.
 */
export async function copyBaseToController(): Promise<void> {
    const stateObj = getTableEditorState();
    const slaveAddr = stateObj?.slaveAddress ?? 0x01;

    const rows = Array.from(
        document.querySelectorAll<HTMLTableRowElement>('#grid-data-rows tr'),
    );

    // Отбираем строки: есть регистр И База ≠ Контроллер
    const targets: HTMLTableRowElement[] = [];
    for (const tr of rows) {
        const addrStr = tr.getAttribute('data-reg');
        if (!addrStr || isNaN(parseInt(addrStr, 16))) continue;
        const dataType = (tr.getAttribute('data-type') || '').toUpperCase();
        if (!baseControllerMismatch(tr, dataType)) continue;
        targets.push(tr);
    }

    if (targets.length === 0) {
        console.log('[BASE→CONTROLLER] Расхождений База/Контроллер нет — запись не требуется.');
        return;
    }

    console.log(`[BASE→CONTROLLER] Параметров к записи: ${targets.length}`);

    const wasPolling = stateObj?.isPolling === true;
    if (wasPolling && stateObj) {
        stateObj.isPolling = false;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const written: WrittenTarget[] = [];
    const REFRESH_DELAY_MS = 4000;

    const overlay = document.createElement('div');
    overlay.id = 'copy-busy-overlay';
    overlay.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:9999',
        'display:flex',
        'flex-direction:column',
        'align-items:center',
        'justify-content:center',
        'gap:12px',
        'background:rgba(0,0,0,0.35)',
        'color:#fff',
        'font-size:14px',
    ].join(';');

    const spinner = document.createElement('div');
    spinner.style.cssText = [
        'width:44px',
        'height:44px',
        'border:4px solid rgba(255,255,255,0.3)',
        'border-top-color:#fff',
        'border-radius:50%',
        'animation:copy-spin 0.8s linear infinite',
    ].join(';');

    const label = document.createElement('span');
    label.textContent = 'Идёт запись в контроллер...';

    if (!document.getElementById('copy-spin-style')) {
        const style = document.createElement('style');
        style.id = 'copy-spin-style';
        style.textContent = '@keyframes copy-spin { to { transform: rotate(360deg); } }';
        document.head.appendChild(style);
    }

    overlay.appendChild(spinner);
    overlay.appendChild(label);
    document.body.appendChild(overlay);

    const removeOverlay = (): void => {
        overlay.remove();
    };

    try {
        // ─── ФАЗА 1: запись всех параметров ──────────────────────────────────
        const t0 = Date.now();
        for (const tr of targets) {
            const result = await writeOneTarget(tr, slaveAddr);
            if (result) written.push(result);
        }
        console.log(
            `[BASE→CONTROLLER] Фаза 1 (запись): ${written.length} из ${targets.length} за ${Date.now() - t0} мс`,
        );

        // ─── Пауза после записи и клик по «Обновить» ───────────────────────
        if (written.length > 0) {
            console.log(
                `[BASE→CONTROLLER] Запись завершена (${written.length}), пауза ${REFRESH_DELAY_MS} мс перед кликом #refresh-btn`,
            );
            await new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS));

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
        const appStateRef = (window as unknown as {
            appState?: { isLoopRunning?: boolean };
        }).appState;

        const waitForLoopStop = async (): Promise<void> => {
            const MAX_WAIT_MS = 4000;
            const STEP_MS = 50;
            let waited = 0;
            while (appStateRef?.isLoopRunning && waited < MAX_WAIT_MS) {
                await new Promise((r) => setTimeout(r, STEP_MS));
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