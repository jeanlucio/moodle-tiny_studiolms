// This file is part of Moodle - https://moodle.org/
//
// Moodle is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Moodle is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with Moodle.  If not, see <https://www.gnu.org/licenses/>.

/**
 * Core application logic for StudioLMS Canvas Composer.
 *
 * @module     tiny_studiolms/app
 * @copyright  2026 Jean Lúcio
 * @license    https://www.gnu.org/copyleft/gpl.html GNU GPL v3 or later
 */

import {Blocks, blockForType, localizeBlockDefaults, widgetBlocks} from './blocks/registry';
import {INVALID_IMPORT_FILE} from './template_import';
import {exportTexts} from './export_label';
import {getString} from 'core/str';
import Templates from 'core/templates';
import Notification from 'core/notification';
import Config from 'core/config';
import ModalEvents from 'core/modal_events';
import {loadTemplates, renderTemplateGrid, saveTemplate, showInlineFeedback,
    exportTemplates, importTemplatesFromFile} from './templateslibrary';
import {initBlock as initAiBlock, initModel as initAiModel} from './aigenerator';
import {init as initAiChat} from './aichat';
import {setContextId} from './context';
import {sanitizeUntrustedHtml, sanitizeUrlFields} from './htmlsanitizer';
import {mergeAiConfig} from './ai_config_types';
import {findPreset} from './preset_match';
import {
    STATE_BOTH, STATE_LIST, STATE_SETTINGS, parseStoredHeight, resolveSplit, splitPercent, stepSplit
} from './split_geometry';

// Canvas state — array of {id, blockDef, config, element, previewEl}
let canvasBlocks = [];
let canvasBlockCounter = 0;

let tinyEditorInstance = null;
let moodleModalInstance = null;
let currentZoom = 1;
let targetEditNode = null;
let presetsData = [];
let aiState = {available: false, keysUrl: ''};
let aiPolicyAgreed = false;
let presetNoticePending = false;
let widgetsEnabled = [];
let widgetsActive = true;
let currentTab = 'components';
let tabsListenerAttached = false;

const tabDataCache = new Map();

const invalidateTabCache = (...tabNames) => {
    tabNames.forEach((t) => tabDataCache.delete(t));
};

/**
 * Save a template and drop the cached list of the tab it belongs to.
 *
 * Every caller that writes a template goes through here, so a tab already opened in this session
 * never keeps showing a list from before the save.
 *
 * @param {string} name Template name.
 * @param {string} content Template HTML.
 * @param {number} isglobal 1 for an official template, 0 for a personal one.
 */
const saveTemplateAndRefresh = async(name, content, isglobal) => {
    await saveTemplate(name, content, isglobal);
    invalidateTabCache(isglobal ? 'global' : 'mine');
};

/**
 * Strip HTML markup from a string. Fields that are not excluded via excludeFromState are meant to
 * hold plain values only (colors, enums, emoji, short text) — the rich HTML fields are re-read
 * from the sanitized TinyMCE DOM via extractDOM instead. Any markup surviving in a plain field is
 * either stale data or an attacker-controlled payload, so it is always removed.
 *
 * A regex like /<[^>]*>/g only strips tags that are actually closed with '>' — an unclosed tag
 * such as '<img src=x onerror=...' (no trailing '>') passes straight through unmodified. DOMParser
 * builds an inert document (see loadTemplateToCanvas below for the same property) and reading
 * textContent back discards every element node regardless of how malformed its markup is.
 *
 * The result is plain text, not HTML-safe text: textContent decodes entities, so '&lt;b&gt;' comes
 * back as the characters '<b>'. That is correct for these fields, which every block renders escaped
 * ({{value}} or its own esc()), but the output must never be placed in a raw HTML sink as is.
 *
 * @param {string} value
 * @returns {string}
 */
const stripHtmlMarkup = (value) => new DOMParser().parseFromString(value, 'text/html').body.textContent || '';

/**
 * Coerce a single decoded value to the type of the block's own default value for that key.
 * A value whose type does not match the default falls back to the default, and any string is
 * stripped of HTML markup.
 *
 * @param {*} value Value decoded from the base64 state.
 * @param {*} sample Corresponding value from the block's defaultData.
 * @returns {*} Sanitized value.
 */
const sanitizeStateValue = (value, sample) => {
    if (typeof sample === 'string') {
        return typeof value === 'string' ? stripHtmlMarkup(value) : sample;
    }
    if (typeof sample === 'number') {
        return typeof value === 'number' && Number.isFinite(value) ? value : sample;
    }
    if (typeof sample === 'boolean') {
        return typeof value === 'boolean' ? value : sample;
    }
    if (Array.isArray(sample)) {
        if (!Array.isArray(value)) {
            return sample;
        }
        const itemSample = sample[0];
        if (itemSample && typeof itemSample === 'object') {
            return value.map((item) => sanitizeStateObject(item, itemSample));
        }
        return value.filter((item) => typeof item === typeof itemSample);
    }
    if (sample && typeof sample === 'object') {
        return sanitizeStateObject(value, sample);
    }
    return sample;
};

/**
 * Rebuild an object using only the keys the block declares in its reference object, sanitizing
 * each value against the matching default. This is what keeps an attacker-controlled
 * data-slms-state attribute from injecting arbitrary keys/markup into a block's config.
 *
 * @param {*} decoded Raw decoded object (or sub-object), possibly attacker-controlled.
 * @param {object} sample Reference object (block defaultData, or a nested default item).
 * @returns {object} Sanitized object with exactly the keys of sample.
 */
const sanitizeStateObject = (decoded, sample) => {
    const source = decoded && typeof decoded === 'object' ? decoded : {};
    const result = {};
    Object.keys(sample).forEach((key) => {
        result[key] = Object.prototype.hasOwnProperty.call(source, key)
            ? sanitizeStateValue(source[key], sample[key])
            : sample[key];
    });
    return result;
};

const StateManager = {
    encode: (data, excludeKeys = []) => {
        const state = Object.assign({}, data);
        excludeKeys.forEach((k) => {
            delete state[k];
        });
        return btoa(encodeURIComponent(JSON.stringify(state)));
    },
    decode: (base64) => {
        try {
            return JSON.parse(decodeURIComponent(atob(base64)));
        } catch (e) {
            return null;
        }
    },
    /**
     * Decode a base64 state and sanitize it against the block's own defaultData schema. Always
     * use this (never decode() directly) when the state comes from DOM content that Moodle did
     * not just generate itself — e.g. content restored from an editor node, or from an imported
     * template — since that HTML can be attacker-controlled and data-slms-state is not covered by
     * TinyMCE's own HTML filter.
     *
     * @param {string} base64
     * @param {object} blockDef Block definition from the Blocks registry.
     * @returns {object|null} Sanitized state, safe to merge into the block config, or null.
     */
    restore: (base64, blockDef) => {
        const decoded = StateManager.decode(base64);
        if (!decoded || !blockDef) {
            return null;
        }
        const sanitized = sanitizeStateObject(decoded, blockDef.defaultData || {});

        // Rich HTML fields (contentHtml, content, text, ...) are declared in excludeFromState
        // specifically so they are never carried inside data-slms-state — they are meant to be
        // re-read from the live, TinyMCE-filtered DOM via the block's own extractDOM instead.
        // sanitizeStateObject() above has no way to know that distinction: defaultData still
        // declares these keys (so their type can be validated), so it happily copies whatever
        // string the attacker put there, only weakly filtered by stripHtmlMarkup(). Force them
        // back to their default here so a block whose extractDOM finds no matching DOM child
        // (a silent no-op, see e.g. callout.js) cannot fall back to an attacker-controlled value.
        const defaultData = blockDef.defaultData || {};
        (blockDef.excludeFromState || []).forEach((key) => {
            if (Object.prototype.hasOwnProperty.call(sanitized, key)) {
                sanitized[key] = defaultData[key];
            }
        });

        return sanitized;
    }
};

const setInsertButtonAsUpdate = () => {
    const btnInsert = document.getElementById('slms-btn-insert');
    if (!btnInsert) {
        return;
    }
    const stateInsert = btnInsert.querySelector('.slms-state-insert');
    const stateUpdate = btnInsert.querySelector('.slms-state-update');
    if (stateInsert) {
        stateInsert.classList.add('d-none');
    }
    if (stateUpdate) {
        stateUpdate.classList.remove('d-none');
    }
    btnInsert.classList.remove('btn-primary');
    btnInsert.classList.add('btn-success');
};

export const initStudioApp = (
    editor,
    modal,
    editData = null,
    canManageGlobal = false,
    presets = [],
    hasAi = false,
    contextId = 0,
    aiKeysUrl = '',
    policyAgreed = false,
    presetNotice = false,
    widgets = [],
    filterActive = true
) => {
    tinyEditorInstance = editor;
    moodleModalInstance = modal;
    currentZoom = 1;
    targetEditNode = null;
    presetsData = presets;
    setContextId(contextId);
    aiState = {available: hasAi, keysUrl: aiKeysUrl};
    aiPolicyAgreed = policyAgreed;
    presetNoticePending = presetNotice;
    widgetsEnabled = widgets;
    widgetsActive = filterActive;
    currentTab = 'components';
    canvasBlocks = [];
    canvasBlockCounter = 0;
    gridInsertTarget = null;

    if (editData && editData.node) {
        targetEditNode = editData.node;
    }

    // With no ready-made layouts to offer the tab would only be an empty page.
    if (presets.length === 0) {
        document.getElementById('slms-tab-presets')?.closest('li')?.remove();
    }

    // The widgets come from the filter: without it, or with every widget turned off, there is nothing to offer.
    if (widgetBlocks(widgetsEnabled).length === 0) {
        document.getElementById('slms-tab-widgets')?.closest('li')?.remove();
    }

    setupNavigation(canManageGlobal);
    setupZoomControls();
    setupGridTargeting();
    setupSidebarSplit();
    setupTabs();
    setupSidebarToggle();
    setupSidebarSearch();
    setupImportExportButtons(canManageGlobal);

    setTimeout(async() => {
        // The blocks' example texts are translated strings: they must be in place before a block is
        // added, drawn as a library thumbnail or filled in from its defaults.
        await localizeBlockDefaults();
        showCanvasEmptyState();

        if (editData && editData.type && editData.state) {
            const blockDef = blockForType(editData.type);
            if (blockDef) {
                const restoredState = StateManager.restore(editData.state, blockDef);

                if (restoredState) {
                    const mergedConfig = Object.assign(
                        JSON.parse(JSON.stringify(blockDef.defaultData)),
                        restoredState
                    );

                    if (blockDef.extractDOM && targetEditNode) {
                        // Deliberately read from the live node, unsanitized, unlike loadTemplateToCanvas.
                        // It is not filtered (Moodle's editor keeps on* attributes on <p>/<i>), but any
                        // handler there already ran inside the editor iframe, same origin, before this
                        // point, so copying it here gives an attacker nothing new. Sanitizing would
                        // instead strip the teacher's own <iframe>/<style> content (an embedded video in
                        // a callout, say), and Update would then write the block back without it.
                        blockDef.extractDOM(targetEditNode, mergedConfig);
                    }

                    await addBlockToCanvas(blockDef, mergedConfig);
                    setInsertButtonAsUpdate();

                    const footerLeft = document.getElementById('slms-footer-left');
                    if (footerLeft && targetEditNode) {
                        const [strDelete, strConfirmDel, strConfirmTitle, strYes, strNo] =
                            await Promise.all([
                                getString('btn_delete', 'tiny_studiolms'),
                                getString('confirm_delete', 'tiny_studiolms'),
                                getString('confirm', 'core'),
                                getString('yes', 'core'),
                                getString('no', 'core'),
                            ]);

                        const btnDelete = document.createElement('button');
                        btnDelete.id = 'slms-btn-delete-block';
                        btnDelete.className = 'btn btn-danger px-3 shadow-sm rounded-pill btn-sm';

                        const delIcon = document.createElement('i');
                        delIcon.className = 'fa-solid fa-trash';
                        delIcon.setAttribute('aria-hidden', 'true');
                        btnDelete.appendChild(delIcon);
                        btnDelete.appendChild(document.createTextNode(' ' + strDelete));

                        btnDelete.onclick = (e) => {
                            e.preventDefault();
                            Notification.confirm(
                                strConfirmTitle,
                                strConfirmDel,
                                strYes,
                                strNo,
                                () => {
                                    tinyEditorInstance.undoManager.transact(() => {
                                        targetEditNode.remove();
                                    });
                                    PopupManager.closeAll();
                                    if (moodleModalInstance) {
                                        moodleModalInstance.hide();
                                    }
                                }
                            );
                        };
                        footerLeft.prepend(btnDelete);
                    }
                }
            }
        }

        renderLibrary();
    }, 100);
};

// -----------------------------------------
// SIDEBAR SPLIT (block properties / component list)
// -----------------------------------------

/** Where the author's choice of split is remembered between sessions. */
const SPLIT_STORAGE_KEY = 'tiny_studiolms.sidebarSplit';
/** Both areas shown; properties only (component list hidden); component list only (properties hidden). */
const SPLIT_BOTH = 'both';
const SPLIT_PROPERTIES = 'properties';
const SPLIT_LIST = 'list';

/** Where the height the author gave the settings is remembered between sessions. */
const SPLIT_HEIGHT_STORAGE_KEY = 'tiny_studiolms.sidebarSplitHeight';
/** Pixels the pointer must travel before a press on the line counts as a drag. */
const SPLIT_DRAG_THRESHOLD = 4;
/** Pixels moved by each arrow key press on the line. */
const SPLIT_KEY_STEP = 24;

/** @type {string} The current split. */
let sidebarSplit = SPLIT_BOTH;

/**
 * Pixels the author gave the settings while both areas are shown, or null for the height the content asks for.
 * It is kept while one of the areas is hidden, so showing it again brings the line back where it was.
 *
 * @type {number|null}
 */
let splitHeight = null;

/** @type {object|null} Button labels, loaded once by setupSidebarSplit(). */
let splitLabels = null;

/**
 * Read the split saved by a previous session; any failure of the storage means "both".
 *
 * @returns {string}
 */
const readStoredSplit = () => {
    try {
        const stored = window.localStorage.getItem(SPLIT_STORAGE_KEY);
        return [SPLIT_PROPERTIES, SPLIT_LIST].includes(stored) ? stored : SPLIT_BOTH;
    } catch (error) {
        return SPLIT_BOTH;
    }
};

/**
 * Show the split on the sidebar and on the two buttons.
 *
 * The handle sits on the line between the settings and the component list. In the middle both arrows are
 * there: up hides the settings, down hides the list. At either end only the arrow that comes back is left,
 * since the other has nowhere to go; when the arrow that had the keyboard focus is the one that goes, the
 * focus moves to the one that stays, so it is never lost.
 */
const renderSidebarSplit = () => {
    const sidebar = document.getElementById('slms-sidebar');
    const up = document.getElementById('slms-split-up');
    const down = document.getElementById('slms-split-down');
    if (!sidebar || !up || !down || !splitLabels) {
        return;
    }
    const focused = [up, down].find((arrow) => arrow === document.activeElement);
    sidebar.classList.toggle('slms-split-properties', sidebarSplit === SPLIT_PROPERTIES);
    sidebar.classList.toggle('slms-split-list', sidebarSplit === SPLIT_LIST);

    const upLabel = sidebarSplit === SPLIT_PROPERTIES ? splitLabels.showLibrary : splitLabels.hideProperties;
    const downLabel = sidebarSplit === SPLIT_LIST ? splitLabels.showProperties : splitLabels.hideLibrary;
    up.setAttribute('aria-label', upLabel);
    up.setAttribute('title', upLabel);
    down.setAttribute('aria-label', downLabel);
    down.setAttribute('title', downLabel);
    up.classList.toggle('d-none', sidebarSplit === SPLIT_LIST);
    down.classList.toggle('d-none', sidebarSplit === SPLIT_PROPERTIES);

    // A height the author set holds only while both areas are shown; otherwise the content decides.
    const explicit = sidebarSplit === SPLIT_BOTH && splitHeight !== null;
    sidebar.classList.toggle('slms-has-split-height', explicit);
    if (explicit) {
        sidebar.style.setProperty('--slms-props-h', `${splitHeight}px`);
    } else {
        sidebar.style.removeProperty('--slms-props-h');
    }
    updateSplitSeparator();
    if (focused?.classList.contains('d-none')) {
        (focused === up ? down : up).focus();
    }
};

/**
 * Pixels shared by the settings and the component list: what the line can be moved over.
 *
 * @returns {number}
 */
const splitTotal = () => {
    const panel = document.getElementById('slms-properties-panel');
    const grid = document.getElementById('slms-library-grid');
    return (panel?.offsetHeight ?? 0) + (grid?.offsetHeight ?? 0);
};

/** Tell a screen reader where the line is, as a percentage. */
const updateSplitSeparator = () => {
    const line = document.getElementById('slms-split-line');
    const panel = document.getElementById('slms-properties-panel');
    if (!line) {
        return;
    }
    line.setAttribute('aria-valuenow', String(splitPercent(sidebarSplit, panel?.offsetHeight ?? 0, splitTotal())));
};

/**
 * Remember the height of the settings for the next session; silently skipped when storage is unavailable.
 */
const storeSplitHeight = () => {
    try {
        if (splitHeight === null) {
            window.localStorage.removeItem(SPLIT_HEIGHT_STORAGE_KEY);
        } else {
            window.localStorage.setItem(SPLIT_HEIGHT_STORAGE_KEY, String(splitHeight));
        }
    } catch (error) {
        // The height simply falls back to what the content asks for the next time the composer opens.
    }
};

/**
 * Change the split.
 *
 * @param {string} split One of the SPLIT_* values.
 * @param {boolean} remember Save it for the next session.
 */
const setSidebarSplit = (split, remember = true) => {
    sidebarSplit = split;
    renderSidebarSplit();
    if (!remember) {
        return;
    }
    try {
        window.localStorage.setItem(SPLIT_STORAGE_KEY, split);
    } catch (error) {
        // Not remembered; the split is simply "both" the next time the composer opens.
    }
};

/**
 * Wire the two arrows of the bar above the component list.
 *
 * @returns {Promise<void>}
 */
const setupSidebarSplit = async() => {
    const up = document.getElementById('slms-split-up');
    const down = document.getElementById('slms-split-down');
    const line = document.getElementById('slms-split-line');
    const sidebar = document.getElementById('slms-sidebar');
    if (!up || !down || !line || !sidebar) {
        return;
    }
    const [hideProperties, hideLibrary, showProperties, showLibrary, lineLabel, lineHint] = await Promise.all([
        getString('split_hide_properties', 'tiny_studiolms'),
        getString('split_hide_library', 'tiny_studiolms'),
        getString('split_show_properties', 'tiny_studiolms'),
        getString('split_show_library', 'tiny_studiolms'),
        getString('split_line', 'tiny_studiolms'),
        getString('split_line_hint', 'tiny_studiolms'),
    ]);
    splitLabels = {hideProperties, hideLibrary, showProperties, showLibrary};
    line.setAttribute('aria-label', lineLabel);
    line.setAttribute('title', lineHint);
    // The range of a focusable separator is set here and not in the template: the HTML checker of the
    // plugin CI refuses these three attributes on the element as written, though a screen reader needs them.
    line.setAttribute('aria-valuemin', '0');
    line.setAttribute('aria-valuemax', '100');
    updateSplitSeparator();

    // Gives the line the state and height the pointer or a key asked for.
    const moveTo = ({state, height}) => {
        if (state === STATE_BOTH) {
            splitHeight = height;
        }
        setSidebarSplit(state, false);
    };
    const persist = () => {
        setSidebarSplit(sidebarSplit);
        storeSplitHeight();
    };

    // The settings open and close with the block selected, so the percentage is read when the line is reached.
    line.addEventListener('focus', updateSplitSeparator);

    let drag = null;
    line.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) {
            return;
        }
        const panel = document.getElementById('slms-properties-panel');
        drag = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startHeight: panel?.offsetHeight ?? 0,
            total: splitTotal(),
            moved: false,
        };
        // Keeps the pointer on the line however fast it moves, and over whatever it passes.
        line.setPointerCapture(event.pointerId);
    });
    line.addEventListener('pointermove', (event) => {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const delta = event.clientY - drag.startY;
        if (!drag.moved && Math.abs(delta) < SPLIT_DRAG_THRESHOLD) {
            return;
        }
        if (!drag.moved) {
            drag.moved = true;
            sidebar.classList.add('slms-resizing-split');
        }
        moveTo(resolveSplit(drag.total, drag.startHeight + delta));
    });
    const endDrag = (event) => {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const moved = drag.moved;
        drag = null;
        sidebar.classList.remove('slms-resizing-split');
        if (moved) {
            persist();
        }
    };
    line.addEventListener('pointerup', endDrag);
    line.addEventListener('pointercancel', endDrag);

    // Double click: back to the height the content asks for.
    line.addEventListener('dblclick', () => {
        splitHeight = null;
        setSidebarSplit(SPLIT_BOTH);
        storeSplitHeight();
    });

    line.addEventListener('keydown', (event) => {
        const panel = document.getElementById('slms-properties-panel');
        const total = splitTotal();
        const height = panel?.offsetHeight ?? 0;
        let next = null;
        if (event.key === 'ArrowUp') {
            next = stepSplit(sidebarSplit, height, total, -SPLIT_KEY_STEP);
        } else if (event.key === 'ArrowDown') {
            next = stepSplit(sidebarSplit, height, total, SPLIT_KEY_STEP);
        } else if (event.key === 'Home') {
            next = {state: STATE_LIST, height: 0};
        } else if (event.key === 'End') {
            next = {state: STATE_SETTINGS, height: total};
        } else if (event.key === 'Enter') {
            splitHeight = null;
            next = {state: STATE_BOTH, height: null};
        }
        if (next === null) {
            return;
        }
        event.preventDefault();
        if (next.height === null) {
            setSidebarSplit(SPLIT_BOTH);
            storeSplitHeight();
            return;
        }
        moveTo(next);
        persist();
    });

    up.addEventListener('click', () => {
        if (sidebarSplit === SPLIT_BOTH) {
            setSidebarSplit(SPLIT_LIST);
        } else if (sidebarSplit === SPLIT_PROPERTIES) {
            setSidebarSplit(SPLIT_BOTH);
        }
    });
    down.addEventListener('click', () => {
        if (sidebarSplit === SPLIT_BOTH) {
            setSidebarSplit(SPLIT_PROPERTIES);
        } else if (sidebarSplit === SPLIT_LIST) {
            setSidebarSplit(SPLIT_BOTH);
        }
    });

    try {
        splitHeight = parseStoredHeight(window.localStorage.getItem(SPLIT_HEIGHT_STORAGE_KEY));
    } catch (error) {
        splitHeight = null;
    }
    setSidebarSplit(readStoredSplit(), false);
};

// -----------------------------------------
// GRID COLUMN TARGET
// -----------------------------------------

/**
 * Columns of a grid block's own preview. The direct-child path keeps the columns of anything nested
 * in a column out of the list.
 */
const GRID_SLOT_SELECTOR = ':scope > .studiolms-grid-wrap > .studiolms-grid-content > .slms-grid-slot';

/** A column that only holds the editor's empty-paragraph placeholder counts as empty. */
const EMPTY_SLOT_PATTERN = /^\s*<p>(?:\s|&nbsp;|<br[^>]*>)*<\/p>\s*$/i;

/**
 * The grid column that receives the next block picked from the library, or null when blocks are
 * added to the end of the canvas as usual.
 *
 * @type {{blockId: number, slot: number}|null}
 */
let gridInsertTarget = null;

/**
 * Get the columns of a grid canvas entry.
 *
 * @param {object} entry Canvas entry of a gridcards block.
 * @returns {Element[]}
 */
const getGridSlots = (entry) => (entry.previewEl ? Array.from(entry.previewEl.querySelectorAll(GRID_SLOT_SELECTOR)) : []);

/**
 * Remove the "next blocks go here" highlight from every column.
 */
const unmarkGridSlots = () => {
    document.querySelectorAll('.slms-grid-slot.slms-slot-target').forEach((slot) => {
        slot.classList.remove('slms-slot-target');
        slot.removeAttribute('data-slms-target-label');
        slot.setAttribute('aria-pressed', 'false');
    });
};

/**
 * Forget the chosen column, so the next block goes to the end of the canvas again.
 */
const clearGridTarget = () => {
    gridInsertTarget = null;
    unmarkGridSlots();
};

/**
 * Highlight the chosen column. Run after every re-render of the grid preview, which rebuilds its columns.
 *
 * @returns {Promise<void>}
 */
const markGridTarget = async() => {
    unmarkGridSlots();
    if (!gridInsertTarget) {
        return;
    }
    const entry = canvasBlocks.find((b) => b.id === gridInsertTarget.blockId);
    const slot = entry ? getGridSlots(entry)[gridInsertTarget.slot] : null;
    if (!slot) {
        // The grid was removed or lost that column (fewer columns now).
        gridInsertTarget = null;
        return;
    }
    slot.classList.add('slms-slot-target');
    slot.setAttribute('aria-pressed', 'true');
    slot.setAttribute('data-slms-target-label', await getString('grid_slot_target', 'tiny_studiolms'));
};

/**
 * Make the columns of a grid preview reachable by keyboard and by screen reader, then restore the highlight.
 *
 * @param {object} entry Canvas entry of a gridcards block.
 * @returns {Promise<void>}
 */
const decorateGridSlots = async(entry) => {
    await Promise.all(getGridSlots(entry).map(async(slot, index) => {
        slot.setAttribute('role', 'button');
        slot.setAttribute('tabindex', '0');
        slot.setAttribute('aria-pressed', 'false');
        slot.setAttribute('aria-label', await getString('grid_slot_aria', 'tiny_studiolms', index + 1));
    }));
    await markGridTarget();
};

// -----------------------------------------
// BLOCKS INSIDE GRID COLUMNS
// -----------------------------------------

/**
 * The block picked inside a grid column, or null.
 *
 * A column holds its blocks as HTML in the slots of the grid, so a block in it has no canvas entry of its own: it is
 * found by its place (the column and its position in it), and its data is read from its markup, as for a block that
 * is opened from the editor. The data object lives here while the block is selected, so what is typed on the canvas
 * and what is changed in the settings go to the same place.
 *
 * @type {{blockId: number, slot: number, index: number, blockDef: object, data: object}|null}
 */
let nestedSelection = null;

/**
 * Writes to the slots of a grid, one after the other. What is typed in a nested block is written on every keystroke,
 * and the insert, the template and a move wait for the last of them.
 *
 * @type {Promise<void>}
 */
let nestedWrites = Promise.resolve();

/**
 * Queue a change to the slots of a grid behind the ones already waiting.
 *
 * @param {Function} task Async function that changes the slots.
 * @returns {Promise<void>}
 */
const queueNestedWrite = (task) => {
    const previous = nestedWrites;
    nestedWrites = (async() => {
        await previous;
        try {
            await task();
        } catch (error) {
            Notification.exception(error);
        }
    })();
    return nestedWrites;
};

/**
 * Parse the markup of a column.
 *
 * @param {*} html The slot as stored; anything that is not a string is an empty column.
 * @returns {HTMLElement} A detached body holding the column's markup.
 */
const parseSlot = (html) => new DOMParser()
    .parseFromString(`<body>${typeof html === 'string' ? html : ''}</body>`, 'text/html').body;

/**
 * The blocks of a column: its direct children that are blocks. Text or anything else the column holds is not one.
 *
 * @param {Element} container A column of the preview, or a parsed one.
 * @returns {Element[]}
 */
const blocksOfSlot = (container) => Array.from(container.children).filter((el) => el.hasAttribute('data-slms-block-type'));

/**
 * Change the blocks of one column and store the result in the slots of the grid.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @param {number} slotIndex Zero-based column.
 * @param {Function} change Gets the parsed column and its blocks, changes them in place.
 */
const changeSlot = (entry, slotIndex, change) => {
    const slots = Array.from(Array.isArray(entry.config.slots) ? entry.config.slots : [],
        (slot) => (typeof slot === 'string' ? slot : ''));
    const body = parseSlot(slots[slotIndex]);
    change(body, blocksOfSlot(body));
    slots[slotIndex] = body.innerHTML;
    entry.config.slots = slots;
};

/**
 * Read the data of a block from its markup, the way a block opened from the editor is read.
 *
 * @param {Element} el The block, in the markup of a column.
 * @param {object} blockDef Definition of the block.
 * @returns {object}
 */
const nestedDataOf = (el, blockDef) => {
    const restored = StateManager.restore(el.getAttribute('data-slms-state') || '', blockDef);
    const data = Object.assign(JSON.parse(JSON.stringify(blockDef.defaultData)), restored || {});
    if (blockDef.extractDOM) {
        blockDef.extractDOM(el, data);
    }
    return sanitizeUrlFields(data);
};

/**
 * Draw the selected block again from its data and put it in its place in the column.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @param {object} selection The nestedSelection to write.
 * @returns {Promise<void>}
 */
const writeNestedBlock = async(entry, selection) => {
    const html = await renderSingleBlockForInsert(selection.blockDef, selection.data);
    const fresh = parseSlot(html).firstElementChild;
    if (!fresh) {
        return;
    }
    changeSlot(entry, selection.slot, (body, blocks) => {
        blocks[selection.index]?.replaceWith(fresh);
    });
};

/**
 * The settings of the selected nested block changed: store it, and draw the grid again.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @returns {Promise<void>}
 */
const onNestedUpdate = async(entry) => {
    const selection = nestedSelection;
    if (!selection || selection.blockId !== entry.id) {
        return;
    }
    await queueNestedWrite(() => writeNestedBlock(entry, selection));
    await renderBlockPreview(entry);
};

/**
 * Read the text typed in the selected nested block back into its data, and store it.
 *
 * Like syncPreviewText() for a block of the canvas, with the same filter on the markup. The grid is not drawn again:
 * that would take the caret out of the field being typed in.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 */
const syncNestedText = (entry) => {
    const selection = nestedSelection;
    if (!selection || selection.blockId !== entry.id || !selection.blockDef.extractDOM) {
        return;
    }
    const el = blocksOfSlot(getGridSlots(entry)[selection.slot])[selection.index];
    if (!el) {
        return;
    }
    const clean = new DOMParser().parseFromString(sanitizeUntrustedHtml(el.outerHTML), 'text/html').body.firstElementChild;
    if (!clean) {
        return;
    }
    selection.blockDef.extractDOM(clean, selection.data);
    queueNestedWrite(() => writeNestedBlock(entry, selection));
};

/**
 * Take the selection mark and the action buttons off the nested blocks of a grid preview, and make the text of
 * every nested block inert again.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 */
const clearNestedDecoration = (entry) => {
    entry.previewEl?.querySelectorAll('.slms-nested-actions').forEach((bar) => bar.remove());
    entry.previewEl?.querySelectorAll('.slms-nested-selected').forEach((el) => el.classList.remove('slms-nested-selected'));
    entry.previewEl?.querySelectorAll('.slms-grid-slot [data-slms-editable]')
        .forEach((el) => el.setAttribute('contenteditable', 'false'));
};

/**
 * Move the selected nested block inside its column, or take it out.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @param {number} direction -1 up, +1 down, 0 to remove it.
 * @returns {Promise<void>}
 */
const moveOrRemoveNested = async(entry, direction) => {
    const selection = nestedSelection;
    if (!selection || selection.blockId !== entry.id) {
        return;
    }
    await nestedWrites;
    let remaining = 0;
    changeSlot(entry, selection.slot, (body, blocks) => {
        const el = blocks[selection.index];
        if (!el) {
            return;
        }
        if (direction === 0) {
            el.remove();
        } else if (direction < 0 && blocks[selection.index - 1]) {
            blocks[selection.index - 1].before(el);
            selection.index -= 1;
        } else if (direction > 0 && blocks[selection.index + 1]) {
            blocks[selection.index + 1].after(el);
            selection.index += 1;
        }
        remaining = blocksOfSlot(body).length;
    });
    if (direction !== 0) {
        // The block moved is still the selected one, in its new place.
        await renderBlockPreview(entry);
        return;
    }
    nestedSelection = null;
    await renderBlockPreview(entry);
    if (remaining === 0) {
        await selectCanvasBlock(entry.id);
        return;
    }
    await selectNestedBlock(entry, selection.slot, Math.min(selection.index, remaining - 1));
};

/**
 * Mark the nested blocks of a grid preview as selectable, and show the selected one: its outline, its action
 * buttons and its text, which can be typed in. Run after every draw of the grid, which rebuilds its columns.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @returns {Promise<void>}
 */
const decorateNestedBlocks = async(entry) => {
    if (!entry.previewEl) {
        return;
    }
    clearNestedDecoration(entry);
    const slots = getGridSlots(entry);
    await Promise.all(slots.map(async(slotEl, slotIndex) => {
        await Promise.all(blocksOfSlot(slotEl).map(async(el, index) => {
            const blockDef = blockForType(el.getAttribute('data-slms-block-type'));
            if (!blockDef) {
                return;
            }
            el.classList.add('slms-nested-block');
            el.setAttribute('tabindex', '0');
            el.setAttribute('role', 'group');
            el.setAttribute('aria-label', await getString(blockDef.titleString, 'tiny_studiolms'));
            el.dataset.slmsSlot = String(slotIndex);
            el.dataset.slmsIndex = String(index);
        }));
    }));

    const selection = nestedSelection;
    if (!selection || selection.blockId !== entry.id) {
        return;
    }
    const slotEl = slots[selection.slot];
    const blocks = slotEl ? blocksOfSlot(slotEl) : [];
    const selected = blocks[selection.index];
    if (!selected) {
        return;
    }
    selected.classList.add('slms-nested-selected');
    selected.querySelectorAll('[data-slms-editable]').forEach((el) => el.setAttribute('contenteditable', 'true'));

    const [strUp, strDown, strRemove] = await Promise.all([
        getString('block_move_up', 'tiny_studiolms'),
        getString('block_move_down', 'tiny_studiolms'),
        getString('block_remove', 'tiny_studiolms'),
    ]);
    const bar = document.createElement('div');
    bar.className = 'slms-nested-actions';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', selected.getAttribute('aria-label') || '');
    bar.style.setProperty('--slms-nested-top', `${selected.offsetTop}px`);
    [
        ['fa-arrow-up', strUp, -1, selection.index === 0],
        ['fa-arrow-down', strDown, 1, selection.index === blocks.length - 1],
        ['fa-xmark', strRemove, 0, false],
    ].forEach(([icon, label, direction, disabled]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `slms-canvas-block-action-btn${direction === 0 ? ' slms-btn-block-remove' : ''}`;
        button.setAttribute('aria-label', label);
        button.title = label;
        button.disabled = disabled;
        button.innerHTML = `<i class="fa-solid ${icon}" aria-hidden="true"></i>`;
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            moveOrRemoveNested(entry, direction);
        });
        bar.appendChild(button);
    });
    slotEl.appendChild(bar);
};

/**
 * Select a block inside a grid column: its own settings take the place of the grid's in the toolbar.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @param {number} slotIndex Zero-based column.
 * @param {number} index Position of the block in the column.
 * @returns {Promise<void>}
 */
const selectNestedBlock = async(entry, slotIndex, index) => {
    await nestedWrites;
    const slots = Array.isArray(entry.config.slots) ? entry.config.slots : [];
    const el = blocksOfSlot(parseSlot(slots[slotIndex]))[index];
    const blockDef = el ? blockForType(el.getAttribute('data-slms-block-type')) : null;
    if (!blockDef || !blockDef.buildToolbar) {
        return;
    }

    document.querySelectorAll('.slms-canvas-block').forEach((block) => block.classList.remove('slms-active-block'));
    entry.element?.classList.add('slms-active-block');
    PopupManager.closeAll();

    const selection = {blockId: entry.id, slot: slotIndex, index, blockDef, data: nestedDataOf(el, blockDef)};
    nestedSelection = selection;

    const toolbarContainer = document.getElementById('slms-top-toolbar');
    if (!toolbarContainer) {
        return;
    }
    toolbarContainer.innerHTML = '';
    const onUpdate = () => onNestedUpdate(entry);
    await blockDef.buildToolbar(toolbarContainer, selection.data, onUpdate, PopupManager);
    const firstBtn = toolbarContainer.querySelector('.slms-toolbar-btn');
    if (blockDef.sharedHover) {
        await addInteractivityTab(toolbarContainer, () => selection.data, onUpdate);
    }
    await addNestedBackButton(toolbarContainer, entry);
    await decorateNestedBlocks(entry);
    if (nestedSelection === selection) {
        firstBtn?.click();
    }
};

/**
 * Put the way back to the grid's own settings at the start of the toolbar of a nested block.
 *
 * @param {HTMLElement} toolbarContainer The toolbar row, already built by the block.
 * @param {object} entry Canvas entry of the gridcards block.
 * @returns {Promise<void>}
 */
const addNestedBackButton = async(toolbarContainer, entry) => {
    const label = await getString('grid_nested_back', 'tiny_studiolms');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'slms-toolbar-btn slms-nested-back';
    button.id = 'tb-nested-back';
    button.innerHTML = `<i class="fa-solid fa-arrow-left" aria-hidden="true"></i> ${label}`;
    (toolbarContainer.querySelector('.slms-toolbar-seg') ?? toolbarContainer).prepend(button);
    button.addEventListener('click', () => selectCanvasBlock(entry.id));
};

/**
 * The block of a grid column under a click, if there is one.
 *
 * What a column holds is inert (so a link in it cannot be followed), so the click lands on the column itself and the
 * block is found by where the pointer is.
 *
 * @param {object} entry Canvas entry of the gridcards block.
 * @param {MouseEvent} event The click.
 * @returns {{slot: number, index: number}|null}
 */
const nestedBlockAt = (entry, event) => {
    const slotEl = event.target.closest ? event.target.closest('.slms-grid-slot') : null;
    const slotIndex = slotEl ? getGridSlots(entry).indexOf(slotEl) : -1;
    if (slotIndex < 0 || event.target.closest('.slms-nested-actions')) {
        return null;
    }
    const index = blocksOfSlot(slotEl).findIndex((el) => {
        const box = el.getBoundingClientRect();
        return event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    });
    return index < 0 ? null : {slot: slotIndex, index};
};

/**
 * Put a new block, with its default settings, at the end of a grid column.
 *
 * The block lands in the grid's slot HTML and is selected, so it can be set up, moved and removed on the canvas
 * like the blocks that are not in a grid.
 *
 * @param {object} gridEntry Canvas entry of the gridcards block.
 * @param {number} slotIndex Zero-based column.
 * @param {object} blockDef Definition of the block to add.
 * @returns {Promise<void>}
 */
const addBlockIntoGridSlot = async(gridEntry, slotIndex, blockDef) => {
    if (blockDef.id === 'gridcards') {
        // The grid's DOM reader (extractDOM) takes every .slms-grid-slot below the grid, so a grid nested
        // in a column would be read as extra columns of the outer one the next time the block is edited.
        showInlineFeedback(await getString('grid_nested_unsupported', 'tiny_studiolms'), 'warning');
        return;
    }
    const nestedConfig = sanitizeUrlFields(JSON.parse(JSON.stringify(blockDef.defaultData)));
    const html = await renderSingleBlockForInsert(blockDef, nestedConfig);
    const slots = Array.isArray(gridEntry.config.slots) ? gridEntry.config.slots : [];
    const current = slots[slotIndex] && !EMPTY_SLOT_PATTERN.test(slots[slotIndex]) ? slots[slotIndex] : '';
    slots[slotIndex] = current + html;
    gridEntry.config.slots = slots;
    await renderBlockPreview(gridEntry);
    // The block just added is the one to set up next, so it is the selected one.
    await selectNestedBlock(gridEntry, slotIndex, blocksOfSlot(parseSlot(slots[slotIndex])).length - 1);
    showInlineFeedback(await getString('grid_block_added', 'tiny_studiolms', slotIndex + 1), 'success');
};

/**
 * Add the block picked in the component library: into the chosen grid column when there is one,
 * otherwise at the end of the canvas.
 *
 * @param {object} blockDef Block definition from the Blocks registry.
 * @returns {Promise<void>}
 */
const addBlockFromLibrary = async(blockDef) => {
    const gridEntry = gridInsertTarget ? canvasBlocks.find((b) => b.id === gridInsertTarget.blockId) : null;
    if (gridEntry) {
        await addBlockIntoGridSlot(gridEntry, gridInsertTarget.slot, blockDef);
        return;
    }
    await addBlockToCanvas(blockDef, null);
};

/**
 * Let the author choose a grid column in the canvas: a click (or Enter / Space) on a column makes it
 * the place for the next blocks picked in the library; the same column again, or anywhere else in
 * the canvas, undoes the choice.
 */
const setupGridTargeting = () => {
    const canvasArea = document.getElementById('slms-canvas-area');
    if (!canvasArea) {
        return;
    }

    const ownSlot = (target) => {
        const slot = target.closest ? target.closest('.slms-grid-slot') : null;
        const preview = slot ? slot.closest('.slms-canvas-block-preview') : null;
        const entry = preview ? canvasBlocks.find((b) => b.previewEl === preview) : null;
        const index = entry ? getGridSlots(entry).indexOf(slot) : -1;
        return index >= 0 ? {entry, index} : null;
    };

    const choose = (hit) => {
        const isChosen = gridInsertTarget
            && gridInsertTarget.blockId === hit.entry.id
            && gridInsertTarget.slot === hit.index;
        if (isChosen) {
            clearGridTarget();
            return;
        }
        gridInsertTarget = {blockId: hit.entry.id, slot: hit.index};
        markGridTarget();
    };

    canvasArea.addEventListener('click', (event) => {
        const hit = ownSlot(event.target);
        if (hit && nestedBlockAt(hit.entry, event)) {
            // Picking a block in a column sets that column as the place for the next blocks, and keeps it there.
            gridInsertTarget = {blockId: hit.entry.id, slot: hit.index};
            markGridTarget();
        } else if (hit) {
            choose(hit);
        } else {
            clearGridTarget();
        }
    });

    canvasArea.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') {
            return;
        }
        if (event.target.classList && event.target.classList.contains('slms-nested-block')
            && event.target.dataset.slmsSlot !== undefined) {
            const preview = event.target.closest('.slms-canvas-block-preview');
            const owner = preview ? canvasBlocks.find((b) => b.previewEl === preview) : null;
            if (owner) {
                event.preventDefault();
                selectNestedBlock(owner, Number(event.target.dataset.slmsSlot), Number(event.target.dataset.slmsIndex));
            }
            return;
        }
        const hit = event.target.classList && event.target.classList.contains('slms-grid-slot')
            ? ownSlot(event.target)
            : null;
        if (hit) {
            event.preventDefault();
            choose(hit);
        }
    });
};

// -----------------------------------------
// CANVAS MANAGEMENT
// -----------------------------------------

/**
 * Add a block to the canvas, auto-select it and render its preview.
 *
 * With a stage the block is built into that detached fragment and neither selected nor scrolled to: the caller
 * adds the fragment to the canvas once, and selects once. A template of twelve blocks that was added one at a
 * time made the canvas grow in twelve steps and rebuilt the toolbar and the settings panel twenty-four times,
 * which showed as a rapid flicker.
 *
 * @param {object} blockDef Block definition from the Blocks registry.
 * @param {object|null} config Initial configuration, or null for defaults.
 * @param {boolean} skipScroll Skip scrollIntoView after adding the block.
 * @param {DocumentFragment|null} stage Detached fragment to build the block into, or null for the canvas.
 * @returns {Promise<void>}
 */
const addBlockToCanvas = async(blockDef, config = null, skipScroll = false, stage = null) => {
    const blockId = ++canvasBlockCounter;
    // Every canvas entry passes here (template, re-edit, preset, AI insert), so URL and target
    // fields of what comes in are validated once for all of them; see sanitizeUrlFields() for why HTML
    // sanitization alone does not cover them. What the teacher types into a popup afterwards is validated again
    // when the block is rendered for the editor (renderSingleBlockForInsert).
    const blockConfig = sanitizeUrlFields(config
        ? JSON.parse(JSON.stringify(config))
        : JSON.parse(JSON.stringify(blockDef.defaultData)));

    const entry = {id: blockId, blockDef, config: blockConfig, element: null, previewEl: null};
    canvasBlocks.push(entry);
    updateClearCanvasButton();

    const blocksList = document.getElementById('slms-canvas-blocks');

    // A staged block leaves the placeholder where it is until the whole fragment is added.
    const emptyState = stage ? null : blocksList.querySelector('.slms-canvas-empty');
    if (emptyState) {
        emptyState.remove();
    }

    const translatedTitle = await getString(blockDef.titleString, 'tiny_studiolms');
    const [strUp, strDown, strRemove] = await Promise.all([
        getString('block_move_up', 'tiny_studiolms'),
        getString('block_move_down', 'tiny_studiolms'),
        getString('block_remove', 'tiny_studiolms'),
    ]);

    const blockEl = document.createElement('div');
    blockEl.className = 'slms-canvas-block';
    blockEl.dataset.canvasBlockId = String(blockId);
    blockEl.setAttribute('role', 'group');
    blockEl.setAttribute('aria-label', translatedTitle);

    const header = document.createElement('div');
    header.className = 'slms-canvas-block-header';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'slms-canvas-block-title';
    titleSpan.textContent = translatedTitle;

    const actions = document.createElement('div');
    actions.className = 'slms-canvas-block-actions';

    const btnUp = document.createElement('button');
    btnUp.type = 'button';
    btnUp.className = 'slms-canvas-block-action-btn slms-btn-block-up';
    btnUp.setAttribute('aria-label', strUp);
    btnUp.title = strUp;
    btnUp.innerHTML = '<i class="fa-solid fa-arrow-up" aria-hidden="true"></i>';

    const btnDown = document.createElement('button');
    btnDown.type = 'button';
    btnDown.className = 'slms-canvas-block-action-btn slms-btn-block-down';
    btnDown.setAttribute('aria-label', strDown);
    btnDown.title = strDown;
    btnDown.innerHTML = '<i class="fa-solid fa-arrow-down" aria-hidden="true"></i>';

    const btnRemove = document.createElement('button');
    btnRemove.type = 'button';
    btnRemove.className = 'slms-canvas-block-action-btn slms-btn-block-remove';
    btnRemove.setAttribute('aria-label', strRemove);
    btnRemove.title = strRemove;
    btnRemove.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';

    actions.appendChild(btnUp);
    actions.appendChild(btnDown);
    actions.appendChild(btnRemove);
    header.appendChild(titleSpan);
    header.appendChild(actions);

    const previewEl = document.createElement('div');
    previewEl.className = 'slms-canvas-block-preview';

    blockEl.appendChild(header);
    blockEl.appendChild(previewEl);

    entry.element = blockEl;
    entry.previewEl = previewEl;
    wirePreviewEditing(entry);

    // Re-check: the empty state may have been injected by showCanvasEmptyState during
    // the awaits above (getString calls yield the event loop, allowing the async
    // Promise in showCanvasEmptyState to resolve and append the placeholder).
    const raceEmptyState = stage ? null : blocksList.querySelector('.slms-canvas-empty');
    if (raceEmptyState) {
        raceEmptyState.remove();
    }

    (stage || blocksList).appendChild(blockEl);

    await renderBlockPreview(entry);

    blockEl.addEventListener('click', (e) => {
        if (e.target.closest('.slms-canvas-block-actions')) {
            return;
        }
        const panel = document.getElementById('slms-properties-panel');
        // A block inside a grid column is a block of its own: its settings replace the grid's.
        const nested = blockDef.id === 'gridcards' ? nestedBlockAt(entry, e) : null;
        if (nested) {
            if (sidebarSplit === SPLIT_LIST) {
                setSidebarSplit(SPLIT_BOTH);
            }
            const current = nestedSelection;
            const alreadySelected = current && current.blockId === blockId
                && current.slot === nested.slot && current.index === nested.index;
            if (!alreadySelected || (panel && panel.classList.contains('d-none'))) {
                selectNestedBlock(entry, nested.slot, nested.index);
            }
            return;
        }
        // Clicking a block means "edit this": bring the properties back if they were hidden. A click on a
        // grid column only picks where the next blocks go, so it leaves the split alone.
        if (sidebarSplit === SPLIT_LIST && !e.target.closest('.slms-grid-slot')) {
            setSidebarSplit(SPLIT_BOTH);
        }
        // Selecting rebuilds the whole toolbar and re-opens its first panel. Doing that for a block
        // that is already active threw away the tab the author was on, so every extra click on the
        // block made the properties panel flicker and jump back to the first tab. The panel being open is
        // part of the condition: switching to a template tab closes it while the block stays active,
        // and a click on the block must then bring it back.
        const propertiesOpen = panel && !panel.classList.contains('d-none');
        // With one of its nested blocks selected the grid is the active block too, and a click on the grid itself
        // must bring its own settings back.
        const nestedOfThis = nestedSelection && nestedSelection.blockId === blockId;
        if (blockEl.classList.contains('slms-active-block') && propertiesOpen && !nestedOfThis) {
            return;
        }
        selectCanvasBlock(blockId);
    });

    btnRemove.addEventListener('click', (e) => {
        e.stopPropagation();
        removeCanvasBlock(blockId);
    });

    btnUp.addEventListener('click', (e) => {
        e.stopPropagation();
        moveCanvasBlock(blockId, -1);
    });

    btnDown.addEventListener('click', (e) => {
        e.stopPropagation();
        moveCanvasBlock(blockId, 1);
    });

    if (stage) {
        return;
    }

    selectCanvasBlock(blockId);

    if (!skipScroll) {
        blockEl.scrollIntoView({behavior: 'smooth', block: 'nearest'});
    }
};

/**
 * Read the text typed in a block's preview back into the block's configuration. The columns of a grid are kept as they
 * were: they hold other blocks, which are stored apart (syncNestedText) and are not what the preview now shows.
 *
 * The preview is rendered from the configuration, and the insert and the template read it from there, so what
 * is typed on the canvas must go back to it or it is lost: at the next redraw (a colour changed in the
 * settings) and at the insert. The block already knows how to read its own text out of its markup, for
 * re-editing a block that is in the editor, and that is used here. The markup goes through the same filter
 * as a stored template first, since a paste can bring anything into an editable field.
 *
 * @param {object} entry Canvas block entry.
 */
const syncPreviewText = (entry) => {
    const root = entry.previewEl.firstElementChild;
    if (!root || !entry.blockDef.extractDOM) {
        return;
    }
    const clean = new DOMParser().parseFromString(sanitizeUntrustedHtml(root.outerHTML), 'text/html')
        .body.firstElementChild;
    if (clean) {
        const slots = entry.config.slots;
        entry.blockDef.extractDOM(clean, entry.config);
        if (entry.blockDef.id === 'gridcards') {
            entry.config.slots = slots;
        }
    }
};

/**
 * Let the text fields of a block's preview be typed in, and keep what is typed.
 *
 * The rest of the preview stays inert (styles.css). Listeners are on the preview element, which is kept when
 * the block is redrawn, so one set serves for the life of the block.
 *
 * @param {object} entry Canvas block entry, with its preview element in place.
 */
const wirePreviewEditing = (entry) => {
    const preview = entry.previewEl;
    // A block that holds other blocks (grid columns) is not edited here: its extractDOM reads the whole block.
    // The text of a nested block can be typed in only while that block is the selected one.
    const editedField = (event) => {
        const field = event.target.closest?.('[contenteditable="true"]');
        if (!field) {
            return null;
        }
        return !field.closest('.slms-grid-slot') || field.closest('.slms-nested-selected') ? field : null;
    };

    preview.addEventListener('input', (event) => {
        const field = editedField(event);
        if (!field) {
            return;
        }
        if (field.closest('.slms-grid-slot')) {
            syncNestedText(entry);
        } else {
            syncPreviewText(entry);
        }
    });
    // A one-line field (a title, a button's label) takes no line break: it would put a block inside an inline.
    preview.addEventListener('keydown', (event) => {
        const field = editedField(event);
        if (event.key === 'Enter' && field && (field.tagName === 'SPAN' || field.classList.contains('slms-single-line'))) {
            event.preventDefault();
        }
    });
    preview.addEventListener('click', (event) => {
        // A button's label sits inside its link, and a click in it must edit, not follow the link.
        if (event.target.closest?.('a')) {
            event.preventDefault();
        }
        // The icon of an accordion or a list of resources shows it open or closed here, without touching the state it
        // starts in.
        if (event.target.closest?.('.slms-acc-icon')) {
            event.target.closest('.studiolms-accordion, .studiolms-resources')?.classList.toggle('slms-closed');
        }
    });
};

/**
 * Render the preview HTML of a canvas block entry.
 *
 * @param {object} entry Canvas block entry.
 * @returns {Promise<void>}
 */
const renderBlockPreview = async(entry) => {
    if (!entry.previewEl) {
        return;
    }
    try {
        const html = await entry.blockDef.renderHtml(entry.config);
        entry.previewEl.innerHTML = html;
        // The preview is display-only except for its text fields (pointer-events: none in styles.css), but
        // that does not stop Tab + Enter from reaching a link or button inside it. tabindex="-1" closes that path while
        // keeping the content readable by screen readers, which inert would hide.
        entry.previewEl.querySelectorAll('a[href], button, input, select, textarea, iframe, [tabindex]')
            .forEach((el) => el.setAttribute('tabindex', '-1'));
        if (entry.blockDef.id === 'gridcards') {
            // What a column holds is a preview of another block: it can be neither clicked nor tabbed into.
            // The fields of the selected nested block are given back their editing after this (decorateNestedBlocks).
            entry.previewEl.querySelectorAll('.slms-grid-slot [contenteditable]').forEach((el) => {
                if (el.getAttribute('contenteditable') === 'true') {
                    el.dataset.slmsEditable = '1';
                }
                el.setAttribute('contenteditable', 'false');
            });
            // After the tabindex pass above, which would otherwise take the columns out of the tab order.
            await decorateGridSlots(entry);
            await decorateNestedBlocks(entry);
        }
    } catch (error) {
        entry.previewEl.innerHTML = '';
        Notification.exception(error);
    }
};

/**
 * Select a canvas block by id, updating the toolbar to that block's controls.
 *
 * @param {number|null} blockId
 * @returns {Promise<void>}
 */
const selectCanvasBlock = async(blockId) => {
    if (gridInsertTarget && gridInsertTarget.blockId !== blockId) {
        clearGridTarget();
    }
    const previousNested = nestedSelection;
    nestedSelection = null;
    if (previousNested) {
        const gridEntry = canvasBlocks.find((b) => b.id === previousNested.blockId);
        if (gridEntry) {
            clearNestedDecoration(gridEntry);
        }
    }

    document.querySelectorAll('.slms-canvas-block').forEach((el) => {
        el.classList.remove('slms-active-block');
    });

    PopupManager.closeAll();

    const toolbarContainer = document.getElementById('slms-top-toolbar');
    if (toolbarContainer) {
        toolbarContainer.innerHTML = '';
    }

    if (blockId === null) {
        showToolbarHint();
        return;
    }

    const entry = canvasBlocks.find((b) => b.id === blockId);
    if (!entry) {
        return;
    }

    if (entry.element) {
        entry.element.classList.add('slms-active-block');
    }

    if (toolbarContainer && entry.blockDef.buildToolbar) {
        await entry.blockDef.buildToolbar(
            toolbarContainer,
            entry.config,
            async(updatedData) => {
                entry.config = updatedData;
                await renderBlockPreview(entry);
            },
            PopupManager
        );
        const firstBtn = toolbarContainer.querySelector('.slms-toolbar-btn');
        if (entry.blockDef.sharedHover) {
            await addInteractivityTab(toolbarContainer, () => entry.config, () => renderBlockPreview(entry));
        }
        if (firstBtn) {
            firstBtn.click();
        }
    } else {
        showToolbarHint();
    }
};

/**
 * Add the Interactivity tab to the toolbar of a block that has no hover effect of its own.
 *
 * The effect is the same for every block (a class on its root), so one tab serves them all instead of a field in
 * the settings of each. The block's own tabs are built by the block; this one is appended to the same row.
 *
 * @param {HTMLElement} toolbarContainer The toolbar row, already built by the block.
 * @param {Function} getData Returns the data of the block the toolbar is for.
 * @param {Function} onChange Draws the block again after the effect changed.
 * @returns {Promise<void>}
 */
const addInteractivityTab = async(toolbarContainer, getData, onChange) => {
    const label = await getString('toolbar_interactivity', 'tiny_studiolms');
    const row = toolbarContainer.querySelector('.slms-toolbar-seg') ?? toolbarContainer;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'slms-toolbar-btn';
    button.id = 'tb-interactivity';
    button.innerHTML = `<i class="fa-solid fa-hand-pointer" aria-hidden="true"></i> ${label}`;
    row.appendChild(button);

    button.addEventListener('click', () => {
        const current = getData().hoverEffect || 'none';
        PopupManager.open(button, 'tiny_studiolms/popup_interactivity', {[`hover_${current}`]: true}, (popup) => {
            popup.querySelector('#pop_hover')?.addEventListener('input', async(event) => {
                getData().hoverEffect = event.target.value;
                await onChange();
            });
        });
    });
};

/**
 * Show the placeholder hint text in the toolbar row.
 */
const showToolbarHint = () => {
    const toolbarContainer = document.getElementById('slms-top-toolbar');
    const hint = document.getElementById('slms-toolbar-hint');
    if (toolbarContainer && !hint) {
        const span = document.createElement('span');
        span.className = 'slms-toolbar-empty-hint';
        span.id = 'slms-toolbar-hint';
        getString('toolbar_select_hint', 'tiny_studiolms').then((str) => {
            span.textContent = str;
            return str;
        }).catch(() => undefined);
        toolbarContainer.appendChild(span);
    }
};

/**
 * Show the "Clear canvas" button only while the canvas holds two or more blocks; with one block the
 * block's own remove button already does the job.
 */
const updateClearCanvasButton = () => {
    document.getElementById('slms-btn-clear-canvas')?.classList.toggle('d-none', canvasBlocks.length < 2);
};

/**
 * Remove a block from the canvas.
 *
 * @param {number} blockId
 */
const removeCanvasBlock = (blockId) => {
    const idx = canvasBlocks.findIndex((b) => b.id === blockId);
    if (idx === -1) {
        return;
    }

    const entry = canvasBlocks[idx];
    if (nestedSelection && nestedSelection.blockId === blockId) {
        nestedSelection = null;
    }
    if (entry.element) {
        entry.element.remove();
    }
    canvasBlocks.splice(idx, 1);
    updateClearCanvasButton();
    if (gridInsertTarget && gridInsertTarget.blockId === blockId) {
        clearGridTarget();
    }

    if (canvasBlocks.length === 0) {
        showCanvasEmptyState();
        selectCanvasBlock(null);
        return;
    }

    const newActiveIdx = Math.min(idx, canvasBlocks.length - 1);
    selectCanvasBlock(canvasBlocks[newActiveIdx].id);
};

/**
 * Move a canvas block up or down in the list.
 *
 * @param {number} blockId
 * @param {number} direction -1 for up, +1 for down.
 */
const moveCanvasBlock = (blockId, direction) => {
    const idx = canvasBlocks.findIndex((b) => b.id === blockId);
    if (idx === -1) {
        return;
    }

    const newIdx = idx + direction;
    if (newIdx < 0 || newIdx >= canvasBlocks.length) {
        return;
    }

    [canvasBlocks[idx], canvasBlocks[newIdx]] = [canvasBlocks[newIdx], canvasBlocks[idx]];

    const blocksList = document.getElementById('slms-canvas-blocks');
    canvasBlocks.forEach((b) => blocksList.appendChild(b.element));
};

/**
 * Display the empty canvas placeholder.
 */
const showCanvasEmptyState = () => {
    const blocksList = document.getElementById('slms-canvas-blocks');
    if (!blocksList || blocksList.querySelector('.slms-canvas-empty')) {
        return;
    }

    Promise.all([
        getString('canvas_empty_hint', 'tiny_studiolms'),
    ]).then(([hint]) => {
        const empty = document.createElement('div');
        empty.className = 'slms-canvas-empty';

        const icon = document.createElement('div');
        icon.className = 'slms-canvas-empty-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = '<i class="fa-solid fa-palette" aria-hidden="true"></i>';

        const text = document.createElement('p');
        text.className = 'slms-canvas-empty-text';
        text.textContent = hint;

        empty.appendChild(icon);
        empty.appendChild(text);
        blocksList.appendChild(empty);
        return empty;
    }).catch(() => undefined);
};

/**
 * Build one block of a stored template into the staging fragment.
 *
 * @param {Element} el The block element, from the parsed (inert) template.
 * @param {DocumentFragment} stage Detached fragment the block is built into.
 * @returns {Promise<void>}
 */
const stageTemplateBlock = async(el, stage) => {
    const type = el.getAttribute('data-slms-block-type');
    const state = el.getAttribute('data-slms-state');
    const blockDef = blockForType(type);

    if (!blockDef) {
        return;
    }

    const blockConfig = JSON.parse(JSON.stringify(blockDef.defaultData));

    if (state) {
        const savedState = StateManager.restore(state, blockDef);
        if (savedState) {
            Object.assign(blockConfig, savedState);
        }
    }

    if (blockDef.extractDOM) {
        // The extractDOM implementations render what they read into the preview, so the node
        // must be filtered first. el comes from parsing raw stored template HTML, which can
        // reach storage via a direct save_template/import_templates call that never went
        // through the editor at all, so a payload in it has not run anywhere yet. (The re-edit
        // path in initStudioApp differs on purpose; see the comment there.)
        // sanitizeUntrustedHtml() strips script-executing constructs (on* attributes,
        // <script>/<iframe>/etc., non-web URL schemes) while keeping this plugin's own
        // data-slms-* attributes and ordinary formatting intact. TinyMCE's own
        // serializer.serialize() is deliberately not used here: Moodle initializes the editor
        // with xss_sanitization:false and a p[*]/i[*] wildcard schema, so the serializer keeps
        // event handler attributes on those two tags rather than stripping them (see
        // htmlsanitizer.js for the full explanation).
        const sanitizedHtml = sanitizeUntrustedHtml(el.outerHTML);
        const sanitizedEl = new DOMParser().parseFromString(sanitizedHtml, 'text/html')
            .body.firstElementChild;
        if (sanitizedEl) {
            blockDef.extractDOM(sanitizedEl, blockConfig);
        }
    }

    await addBlockToCanvas(blockDef, blockConfig, true, stage);
};

/**
 * Parse template HTML and load each SLMS block into the canvas.
 *
 * @param {string} htmlContent Raw HTML with data-slms-block-type elements.
 * @param {string} tplName Optional template name for display.
 * @returns {Promise<void>}
 */
export const loadTemplateToCanvas = async(htmlContent, tplName = '') => {
    // HtmlContent is arbitrary stored template HTML — never trusted markup (see
    // StateManager.restore() above for the same concern on a single block's own state).
    // DOMParser builds a separate, inert document: unlike assigning to a live div's innerHTML,
    // it never fetches images or fires event handlers, so reading attributes off it here cannot
    // execute a payload crafted into the template.
    const parsed = new DOMParser().parseFromString(htmlContent, 'text/html');
    // Only the blocks at the top: the ones inside the columns of a grid belong to the grid, which holds them in its own
    // settings, and adding them again would put each of them on the canvas a second time.
    const blockElements = [...parsed.body.querySelectorAll('[data-slms-block-type]')]
        .filter((el) => !el.parentElement?.closest('[data-slms-block-type]'));

    if (blockElements.length === 0) {
        showInlineFeedback(
            await getString('canvas_no_slms_blocks', 'tiny_studiolms'),
            'warning'
        );
        return;
    }

    const firstNewIdx = canvasBlocks.length;
    const stage = document.createDocumentFragment();

    try {
        for (const el of blockElements) {
            await stageTemplateBlock(el, stage);
        }
    } finally {
        // One insertion and one selection, whatever happened above: the blocks already built are in the
        // list of canvas blocks, so they must be in the canvas too.
        const blocksList = document.getElementById('slms-canvas-blocks');
        blocksList.querySelector('.slms-canvas-empty')?.remove();
        blocksList.appendChild(stage);
    }

    if (canvasBlocks[firstNewIdx]) {
        await selectCanvasBlock(canvasBlocks[firstNewIdx].id);
        canvasBlocks[firstNewIdx].element.scrollIntoView({behavior: 'smooth', block: 'nearest'});
    }

    if (tplName) {
        showInlineFeedback(tplName, 'info');
    }
};

// -----------------------------------------
// INSERT INTO TINYMCE
// -----------------------------------------

/**
 * Render a single block into a fully attributed HTML string.
 *
 * @param {object} blockDef
 * @param {object} rawConfig The configuration of the block, as it is now.
 * @returns {Promise<string>}
 */
const renderSingleBlockForInsert = async(blockDef, rawConfig) => {
    // What the teacher typed into a popup after the block was added has not been through addBlockToCanvas(), so the
    // address and target fields are validated here too, at the one place every insert and every saved template passes.
    const config = sanitizeUrlFields(rawConfig);
    const rawHtml = await blockDef.renderHtml(config);
    const excludeKeys = blockDef.excludeFromState || [];
    const base64State = StateManager.encode(config, excludeKeys);

    const temp = document.createElement('div');
    temp.innerHTML = rawHtml.trim();
    const root = temp.firstElementChild;

    if (root) {
        root.setAttribute('data-slms-block-type', blockDef.id);
        root.setAttribute('data-slms-state', base64State);
        if (blockDef.id !== 'table') {
            root.classList.add('mceNonEditable');
        }
        return root.outerHTML;
    }
    return rawHtml;
};

/**
 * Render a preset definition into flat HTML with SLMS block attributes.
 *
 * @param {object} preset
 * @returns {Promise<string>}
 */
const renderPresetToHtml = async(preset) => {
    if (preset.content) {
        return preset.content;
    }
    const parts = [];
    for (const block of preset.blocks) {
        const blockDef = Blocks[block.type];
        if (!blockDef) {
            continue;
        }
        const config = mergeAiConfig(blockDef.defaultData, block.config);
        try {
            parts.push(await renderSingleBlockForInsert(blockDef, config));
        } catch (e) {
            // One block that cannot be drawn must not take the whole layout down with it.
            window.console.error('StudioLMS: render error for', block.type, e);
        }
    }
    return parts.join('');
};

/**
 * Insert all canvas blocks into the TinyMCE editor and close the modal.
 *
 * @returns {Promise<void>}
 */
const insertCanvasToEditor = async() => {
    if (canvasBlocks.length === 0) {
        return;
    }

    try {
        await nestedWrites;
        const parts = [];
        for (const entry of canvasBlocks) {
            parts.push(await renderSingleBlockForInsert(entry.blockDef, entry.config));
        }

        // Blocks go in back to back: an empty paragraph between them only added a blank line. The
        // caret can still be placed between two non-editable blocks (TinyMCE's block caret), and the
        // single paragraph at the end gives the author somewhere to keep typing after the last one.
        const finalHtml = `${parts.join('')}<p><br></p>`;

        tinyEditorInstance.undoManager.transact(() => {
            // Editing a block in place: every block now on the canvas takes the old block's place. Inserting
            // at the caret would put them inside the old block (its text is the editable part, so that is
            // where the caret is) and leave the old block behind.
            const temp = document.createElement('div');
            temp.innerHTML = parts.join('');
            const newNodes = [...temp.children];
            if (targetEditNode && newNodes.length > 0) {
                targetEditNode.replaceWith(...newNodes);
            } else if (!targetEditNode) {
                tinyEditorInstance.insertContent(finalHtml);
            }
        });

        if (moodleModalInstance) {
            moodleModalInstance.hide();
        }
    } catch (error) {
        Notification.exception(error);
    }
};

// -----------------------------------------
// NAVIGATION & CONTROLS
// -----------------------------------------

const setupNavigation = (canManageGlobal = false) => {
    const btnInsert = document.getElementById('slms-btn-insert');
    if (btnInsert) {
        btnInsert.addEventListener('click', () => {
            insertCanvasToEditor();
        });
    }

    setupSaveTemplateButton(canManageGlobal);
    setupClearCanvasButton();
};

/** Where the author's sidebar width is remembered between sessions. */
const SIDEBAR_WIDTH_STORAGE_KEY = 'tiny_studiolms.sidebarWidth';
/** Narrowest the sidebar may be dragged; matches the min-width in styles.css. */
const SIDEBAR_MIN_WIDTH = 240;
/** Widest the sidebar may be dragged, as a share of the composer width. */
const SIDEBAR_MAX_SHARE = 0.6;
/** Pixels the pointer must travel before a press on the handle counts as a drag, not a click. */
const SIDEBAR_DRAG_THRESHOLD = 4;
/** Pixels moved by each arrow key press. */
const SIDEBAR_KEY_STEP = 24;
/** Same breakpoint as the drawer layout in styles.css, where the sidebar overlays the canvas. */
const SIDEBAR_DRAWER_QUERY = '(max-width: 767.98px)';

/**
 * Read the sidebar width saved by a previous session.
 *
 * Storage can be blocked (private windows, site data cleared), so any failure just means "no saved width".
 *
 * @returns {number|null}
 */
const readStoredSidebarWidth = () => {
    try {
        const stored = parseInt(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY), 10);
        return Number.isFinite(stored) && stored >= SIDEBAR_MIN_WIDTH ? stored : null;
    } catch (error) {
        return null;
    }
};

/**
 * Remember the sidebar width for the next session; silently skipped when storage is unavailable.
 *
 * @param {number} width
 */
const storeSidebarWidth = (width) => {
    try {
        window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(width)));
    } catch (error) {
        // The width simply falls back to the default the next time the composer opens.
    }
};

/**
 * Wire the divider between the sidebar and the canvas: a click collapses or expands the sidebar,
 * dragging it (or the left/right arrow keys) resizes the sidebar.
 */
const setupSidebarToggle = () => {
    const btn = document.getElementById('slms-sidebar-toggle');
    const sidebar = document.getElementById('slms-sidebar');
    const icon = document.getElementById('slms-sidebar-toggle-icon');
    const layout = sidebar ? sidebar.closest('.slms-composer-layout') : null;

    if (!btn || !sidebar || !layout) {
        return;
    }

    const isDrawer = () => window.matchMedia(SIDEBAR_DRAWER_QUERY).matches;
    const isCollapsed = () => sidebar.classList.contains('slms-sidebar-collapsed');
    // The sidebar sits on the inline-start side, so dragging towards the end widens it in LTR only.
    const direction = () => (window.getComputedStyle(layout).direction === 'rtl' ? -1 : 1);

    const applyWidth = (width) => {
        const max = Math.max(SIDEBAR_MIN_WIDTH, Math.floor(layout.clientWidth * SIDEBAR_MAX_SHARE));
        const clamped = Math.min(Math.max(Math.round(width), SIDEBAR_MIN_WIDTH), max);
        layout.style.setProperty('--slms-sidebar-w', `${clamped}px`);
        return clamped;
    };

    // The width the sidebar is heading for. Its rendered width trails this while the flex-basis
    // transition runs, so stepping from the rendered width made quick key presses land on odd values.
    const currentWidth = () => {
        const target = parseFloat(layout.style.getPropertyValue('--slms-sidebar-w'));
        return Number.isFinite(target) ? target : sidebar.getBoundingClientRect().width;
    };

    // Not clamped to the composer width here: the modal may not be laid out yet, and the max-width in
    // styles.css already keeps an oversized saved value in bounds.
    const savedWidth = readStoredSidebarWidth();
    if (savedWidth !== null) {
        layout.style.setProperty('--slms-sidebar-w', `${savedWidth}px`);
    }

    let drag = null;
    // A drag ends with a click on the same element; it must not also collapse the sidebar.
    let dragEnded = false;

    btn.addEventListener('pointerdown', (event) => {
        dragEnded = false;
        if (event.button !== 0 || isDrawer() || isCollapsed()) {
            return;
        }
        drag = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: currentWidth(),
            moved: false,
        };
        btn.setPointerCapture(event.pointerId);
    });

    btn.addEventListener('pointermove', (event) => {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const delta = (event.clientX - drag.startX) * direction();
        if (!drag.moved && Math.abs(delta) < SIDEBAR_DRAG_THRESHOLD) {
            return;
        }
        if (!drag.moved) {
            drag.moved = true;
            // Switches the width transition off for the duration of the drag, or the sidebar trails the pointer.
            layout.classList.add('slms-resizing');
        }
        applyWidth(drag.startWidth + delta);
    });

    const endDrag = (event) => {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const moved = drag.moved;
        drag = null;
        layout.classList.remove('slms-resizing');
        if (moved) {
            dragEnded = true;
            storeSidebarWidth(currentWidth());
        }
    };
    btn.addEventListener('pointerup', endDrag);
    btn.addEventListener('pointercancel', endDrag);

    btn.addEventListener('keydown', (event) => {
        dragEnded = false;
        if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || isDrawer() || isCollapsed()) {
            return;
        }
        event.preventDefault();
        const towardsEnd = event.key === 'ArrowRight' ? 1 : -1;
        storeSidebarWidth(applyWidth(currentWidth() + towardsEnd * direction() * SIDEBAR_KEY_STEP));
    });

    btn.addEventListener('click', () => {
        if (dragEnded) {
            dragEnded = false;
            return;
        }
        const collapsed = sidebar.classList.toggle('slms-sidebar-collapsed');
        if (icon) {
            icon.classList.toggle('fa-chevron-right', collapsed);
            icon.classList.toggle('fa-chevron-left', !collapsed);
        }
    });
};

const setupZoomControls = () => {
    const btnIn = document.getElementById('slms-zoom-in');
    const btnOut = document.getElementById('slms-zoom-out');
    const lblZoom = document.getElementById('slms-zoom-level');
    const blocksList = document.getElementById('slms-canvas-blocks');
    const canvasArea = document.getElementById('slms-canvas-area');

    if (!btnIn || !btnOut || !lblZoom || !blocksList) {
        return;
    }

    const updateZoom = (newZoom) => {
        currentZoom = Math.max(0.5, Math.min(newZoom, 1.5));
        lblZoom.textContent = `${Math.round(currentZoom * 100)}%`;
        blocksList.style.transform = `scale(${currentZoom})`;
    };

    btnIn.addEventListener('click', () => updateZoom(currentZoom + 0.1));
    btnOut.addEventListener('click', () => updateZoom(currentZoom - 0.1));

    lblZoom.style.cursor = 'pointer';
    lblZoom.addEventListener('click', () => {
        if (currentZoom !== 1) {
            updateZoom(1);
        }
    });

    if (canvasArea) {
        canvasArea.addEventListener('wheel', (e) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                updateZoom(currentZoom + (e.deltaY > 0 ? -0.05 : 0.05));
            }
        }, {passive: false});
    }
};

const setupTabs = () => {
    if (tabsListenerAttached) {
        return;
    }
    tabsListenerAttached = true;

    // Use document-level capture delegation so the listener fires regardless of
    // where in the DOM #studiolms-app ends up (modal attachment point, fullscreen
    // element, etc.) and before any inner handler can stop propagation.
    document.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-slms-tab]');
        if (!btn) {
            return;
        }
        if (!btn.closest('#studiolms-app')) {
            return;
        }
        switchTab(btn.getAttribute('data-slms-tab'));
    }, true);
};

// -----------------------------------------
// TABS & LIBRARY
// -----------------------------------------

/**
 * Convert preset definitions into template-compatible objects.
 *
 * @param {Array} presets
 * @returns {Promise<Array>}
 */
const renderPresetsAsTemplates = async(presets) => {
    const result = [];
    for (const preset of presets) {
        try {
            const content = await renderPresetToHtml(preset);
            result.push({
                id: null,
                name: preset.name,
                content,
                isglobal: 1,
                ismine: false,
                isfavourite: false,
                isPreset: true,
            });
        } catch (e) {
            window.console.error('StudioLMS: error rendering preset', preset.name, e);
        }
    }
    return result;
};

/**
 * Mark one tab as the active one, and every other as not.
 *
 * The search, the properties panel and the screen reader all find the current tab through this mark, so it
 * is set here, the single place every tab change goes through, and not by each caller.
 *
 * @param {string} tabName Value of the tab's data-slms-tab attribute.
 */
const markActiveTab = (tabName) => {
    document.querySelectorAll('#studiolms-app [data-slms-tab]').forEach((tab) => {
        const isActive = tab.getAttribute('data-slms-tab') === tabName;
        tab.classList.toggle('active', isActive);
        tab.setAttribute('aria-selected', String(isActive));
    });
};

/**
 * Tell the teacher, once, that the ready-made layouts are not in their language and can be made so.
 *
 * Only a language without a folder of its own under presets/ gets here: it is shown the English layouts. The
 * notice is saved as seen the moment it is shown, so it is never asked again, here or in another session; the
 * preference is declared by lib.php. A failure to save it is not worth an error: the notice would at worst
 * appear once more.
 *
 * @param {HTMLElement} grid The library grid, already drawn.
 */
const showPresetLanguageNotice = async(grid) => {
    presetNoticePending = false;

    const [message, closeLabel, UserRepository] = await Promise.all([
        getString('preset_language_notice', 'tiny_studiolms'),
        getString('closebuttontitle', 'core'),
        import('core_user/repository'),
    ]);

    const notice = document.createElement('div');
    notice.className = 'alert alert-info slms-preset-notice small mb-0';
    notice.setAttribute('role', 'note');
    notice.textContent = message;

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'slms-preset-notice-close';
    close.setAttribute('aria-label', closeLabel);
    close.innerHTML = '<span aria-hidden="true">&times;</span>';
    close.addEventListener('click', () => notice.remove());
    notice.appendChild(close);

    grid.prepend(notice);
    try {
        await UserRepository.setUserPreference('tiny_studiolms_presetnotice_seen', 1);
    } catch (error) {
        // Not worth an error: at worst the notice appears once more.
        window.console.warn('StudioLMS: could not save the notice preference', error);
    }
};

const AI_TABS = ['ai-block', 'ai-model', 'ai-chat'];

/**
 * Make sure the user has accepted the site's AI usage policy before an AI tab opens.
 *
 * What is typed in those tabs goes to an external provider, so, as tiny_aiplacement does, the core's own
 * policy dialogue is shown the first time and the answer is kept by the core. Nothing is asked when no AI
 * is available, since nothing would be sent. The core AI modules are loaded here and not at the top of the
 * file, so a problem with them can only affect the AI tabs and never the whole editor toolbar.
 *
 * @returns {Promise<boolean>} True when the policy is accepted, false when the user dismissed it.
 */
const ensureAiPolicy = async() => {
    if (!aiState.available) {
        return true;
    }

    const [Policy, PolicyModal] = await Promise.all([
        import('core_ai/policy'),
        import('core_ai/policymodal'),
    ]);

    Policy.preconfigurePolicyState(Config.userId, aiPolicyAgreed);
    if (await Policy.getPolicyStatus(Config.userId)) {
        return true;
    }

    const modal = await PolicyModal.create();
    // Whichever way the dialogue closes, the answer is read back from the policy module. The accept button of the
    // core closes the dialogue before it records the answer, both in the same click: the answer is read once that
    // click is over, or the dialogue reads as declined and the tab does not open.
    const accepted = await new Promise((resolve) => {
        modal.getRoot().on(ModalEvents.hidden, async() => {
            await afterThisEvent();
            resolve(Boolean(await Policy.getPolicyStatus(Config.userId)));
        });
    });
    return accepted && await policyRecordedOnServer();
};

/**
 * Waits until the event being handled is over.
 *
 * @returns {Promise<void>}
 */
const afterThisEvent = () => new Promise(resolve => setTimeout(resolve));

/**
 * Waits until the server has recorded the acceptance of the AI usage policy.
 *
 * The accept button of the core records the answer with a request it does not wait for, and the server refuses an
 * AI request from a user who has not accepted the policy: the request that follows the dialogue must not overtake
 * the one that records the answer.
 *
 * @returns {Promise<boolean>} True once the server has the answer, false if it never arrives.
 */
const policyRecordedOnServer = async() => {
    const {getPolicyStatus} = await import('core_ai/repository');
    for (let check = 0; check < 10; check++) {
        try {
            const {status} = await getPolicyStatus(Config.userId);
            if (status) {
                return true;
            }
        } catch (error) {
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return false;
};

/**
 * Draws the tabs that offer blocks (the components and the widgets), which share the library grid.
 *
 * @param {string} tabName Value of the tab's data-slms-tab attribute.
 * @returns {Promise<boolean>} True when the tab was one of them and has been drawn.
 */
const showBlockTab = async(tabName) => {
    if (tabName === 'components') {
        renderLibrary();
        return true;
    }
    if (tabName === 'widgets') {
        await renderWidgetsTab();
        return true;
    }
    return false;
};

const switchTab = async(tabName) => {
    if (AI_TABS.includes(tabName) && !(await ensureAiPolicy())) {
        // Declined: the tab the user came from stays on the screen.
        markActiveTab(currentTab);
        return;
    }
    currentTab = tabName;
    markActiveTab(tabName);
    PopupManager.closeAll();

    const grid = document.getElementById('slms-library-grid');
    const tabToolbar = document.getElementById('slms-tab-toolbar');
    const sidebar = document.getElementById('slms-sidebar');

    if (tabToolbar) {
        tabToolbar.classList.toggle('d-none', tabName !== 'mine');
    }

    if (sidebar) {
        sidebar.classList.toggle('slms-tab-mine', tabName === 'mine');
        sidebar.classList.toggle('slms-tab-favourites', tabName === 'favourites');
    }

    if (grid) {
        grid.style.gridTemplateColumns = '';
    }

    if (await showBlockTab(tabName)) {
        return;
    }

    if (!grid) {
        return;
    }

    grid.innerHTML = '';

    if (tabName === 'ai-block' || tabName === 'ai-model' || tabName === 'ai-chat') {
        grid.style.gridTemplateColumns = '1fr';

        if (tabName === 'ai-chat') {
            await initAiChat(grid, aiState, presetsData, {
                onApplyPreset: async(presetName) => {
                    const found = findPreset(presetsData, presetName);
                    if (!found) {
                        // The card was confirmed, so silence would look like a broken feature.
                        showInlineFeedback(await getString('ai_chat_preset_not_found', 'tiny_studiolms', presetName), 'warning');
                        return;
                    }
                    const html = await renderPresetToHtml(found);
                    await loadTemplateToCanvas(html, found.name);
                },
                onGenerateTemplate: async(preset) => {
                    const html = await renderPresetToHtml(preset);
                    await loadTemplateToCanvas(html, preset.name);
                },
            });
            return;
        }

        const aiCallbacks = {
            onConfigure: async(blockDef, mergedConfig) => {
                await addBlockToCanvas(blockDef, mergedConfig);
            },
            onInsert: async(type, data) => {
                if (type === 'block') {
                    await addBlockToCanvas(data.blockDef, data.config);
                } else {
                    const html = await renderPresetToHtml(data);
                    await loadTemplateToCanvas(html);
                }
            },
            onSave: async(name, type, data) => {
                const html = type === 'block'
                    ? await renderSingleBlockForInsert(data.blockDef, data.config)
                    : await renderPresetToHtml(data);
                await saveTemplateAndRefresh(name, html, 0);
                showInlineFeedback(await getString('tpl_saved', 'tiny_studiolms'), 'success');
            },
        };
        if (tabName === 'ai-block') {
            await initAiBlock(grid, aiState, aiCallbacks);
        } else {
            await initAiModel(grid, aiState, aiCallbacks);
        }
        return;
    }

    try {
        if (!tabDataCache.has(tabName)) {
            if (tabName === 'presets') {
                tabDataCache.set('presets', await renderPresetsAsTemplates(presetsData));
            } else {
                tabDataCache.set(tabName, await loadTemplates(tabName));
            }
        }
        const templates = tabDataCache.get(tabName) ?? [];
        await renderTemplateGrid(grid, templates, {
            onLoadToCanvas: loadTemplateToCanvas,
            onInvalidateCache: invalidateTabCache,
        });
        if (tabName === 'presets' && presetNoticePending && presetsData.length > 0) {
            await showPresetLanguageNotice(grid);
        }
    } catch (error) {
        Notification.exception(error);
    }
};

/**
 * Draws a card for each block definition into the library grid, as thumbnails that add the block when picked.
 *
 * @param {HTMLElement} grid The library grid.
 * @param {object[]} blockDefs The block definitions to offer.
 */
const renderBlockCards = (grid, blockDefs) => {
    blockDefs.forEach(async(blockDef) => {
        const card = document.createElement('div');
        card.className = 'slms-card';
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        grid.appendChild(card);

        try {
            const translatedTitle = await getString(blockDef.titleString, 'tiny_studiolms');
            card.setAttribute('aria-label', translatedTitle);
            card.dataset.slmsLabel = translatedTitle.toLowerCase();
            // Stable, language-independent hook for automated tests (Behat) — aria-label is
            // translated and cannot be used to target a specific block type reliably.
            card.dataset.slmsBlockId = blockDef.id;

            card.addEventListener('click', (e) => {
                e.preventDefault();
                addBlockFromLibrary(blockDef);
            });

            card.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    addBlockFromLibrary(blockDef);
                }
            });

            const thumbWrapper = document.createElement('div');
            thumbWrapper.className = 'slms-card-thumb-wrapper';

            const thumbContent = document.createElement('div');
            thumbContent.className = 'slms-card-thumb-content';

            try {
                thumbContent.innerHTML = await blockDef.renderHtml(blockDef.defaultData);
            } catch (renderErr) {
                const icon = document.createElement('span');
                icon.setAttribute('aria-hidden', 'true');
                icon.innerHTML = blockDef.icon
                    ? `<span aria-hidden="true">${blockDef.icon}</span>`
                    : '<i class="fa-solid fa-cube" aria-hidden="true"></i>';
                thumbContent.appendChild(icon);
            }

            thumbWrapper.appendChild(thumbContent);
            card.appendChild(thumbWrapper);

            const label = document.createElement('div');
            label.className = 'slms-card-thumb-label';
            label.textContent = translatedTitle;
            label.title = translatedTitle;
            card.appendChild(label);

            const searchInput = document.getElementById('slms-sidebar-search');
            if (searchInput && searchInput.value.trim()) {
                const query = searchInput.value.toLowerCase().trim();
                card.style.display = card.dataset.slmsLabel.includes(query) ? '' : 'none';
            }

        } catch (error) {
            card.remove();
            window.console.error('StudioLMS: Error rendering block library card', error);
        }
    });
};

const renderLibrary = () => {
    const grid = document.getElementById('slms-library-grid');
    if (!grid) {
        return;
    }

    grid.innerHTML = '';
    grid.style.gridTemplateColumns = '';
    renderBlockCards(grid, Object.values(Blocks));
};

/**
 * Draws the Widgets tab: a note on what the widgets are, a warning when the filter is not on in this course, and a card
 * for each widget the filter offers. The cards are blocks that only write the marker of the widget.
 */
const renderWidgetsTab = async() => {
    const grid = document.getElementById('slms-library-grid');
    if (!grid) {
        return;
    }

    grid.innerHTML = '';
    grid.style.gridTemplateColumns = '';

    const notes = [await getString('widgets_intro', 'tiny_studiolms')];
    if (!widgetsActive) {
        notes.push(await getString('widgets_inactive', 'tiny_studiolms'));
    }
    notes.forEach((text, index) => {
        const note = document.createElement('p');
        note.className = `slms-widgets-note small ${index === 0 ? 'text-body' : 'fw-bold'}`;
        note.textContent = text;
        grid.appendChild(note);
    });

    renderBlockCards(grid, widgetBlocks(widgetsEnabled));
};

// -----------------------------------------
// SIDEBAR SEARCH
// -----------------------------------------

const setupSidebarSearch = () => {
    const input = document.getElementById('slms-sidebar-search');
    if (!input) {
        return;
    }

    input.addEventListener('input', () => {
        const query = input.value.toLowerCase().trim();
        const activeTabEl = document.querySelector('[data-slms-tab].active');
        const tabName = activeTabEl ? activeTabEl.getAttribute('data-slms-tab') : 'components';

        if (tabName === 'components' || tabName === 'widgets') {
            document.querySelectorAll('#slms-library-grid .slms-card').forEach((card) => {
                const lbl = (card.dataset.slmsLabel || '').toLowerCase();
                card.style.display = (!query || lbl.includes(query)) ? '' : 'none';
            });
        } else {
            document.querySelectorAll('#slms-library-grid .slms-tpl-card').forEach((card) => {
                const nameEl = card.querySelector('.slms-tpl-name');
                const text = nameEl ? nameEl.textContent.toLowerCase() : '';
                card.style.display = (!query || text.includes(query)) ? '' : 'none';
            });
        }
    });
};

// -----------------------------------------
// SAVE TEMPLATE
// -----------------------------------------

// -----------------------------------------
// CLEAR CANVAS
// -----------------------------------------

/**
 * Wire the "Clear canvas" button: after a confirmation it empties the canvas. Only the draft is
 * affected; the content already in the editor is changed by Insert/Update, never by this button.
 */
const setupClearCanvasButton = () => {
    const btn = document.getElementById('slms-btn-clear-canvas');
    if (!btn) {
        return;
    }

    btn.addEventListener('click', async() => {
        const total = canvasBlocks.length;
        const [title, message, yes, no] = await Promise.all([
            getString('btn_clear_canvas', 'tiny_studiolms'),
            getString('confirm_clear_canvas', 'tiny_studiolms', total),
            getString('yes', 'core'),
            getString('no', 'core'),
        ]);

        Notification.confirm(title, message, yes, no, () => {
            canvasBlocks.forEach((entry) => entry.element?.remove());
            canvasBlocks = [];
            nestedSelection = null;
            clearGridTarget();
            updateClearCanvasButton();
            showCanvasEmptyState();
            selectCanvasBlock(null);
        });
    });
};

const setupSaveTemplateButton = (canManageGlobal = false) => {
    const btn = document.getElementById('slms-btn-save-template');
    if (!btn) {
        return;
    }

    btn.addEventListener('click', async() => {
        if (canvasBlocks.length === 0) {
            return;
        }

        try {
            const stringsToLoad = [
                getString('btn_save_template', 'tiny_studiolms'),
                getString('placeholder_tpl_name', 'tiny_studiolms'),
                getString('ok', 'core'),
                getString('cancel', 'core'),
            ];
            if (canManageGlobal) {
                stringsToLoad.push(getString('mark_as_global', 'tiny_studiolms'));
            }
            const [strTitle, strPlaceholder, strOk, strCancel, strMarkGlobal = ''] =
                await Promise.all(stringsToLoad);

            const anchor = document.getElementById('slms-editor-footer');
            if (!anchor) {
                return;
            }

            const existingForm = document.getElementById('slms-save-tpl-form');
            if (existingForm) {
                existingForm.remove();
                return;
            }

            const form = document.createElement('div');
            form.id = 'slms-save-tpl-form';
            form.className = 'slms-save-tpl-form d-flex align-items-center gap-2 px-3 py-2 border-top';

            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'form-control form-control-sm';
            input.placeholder = strPlaceholder;
            input.setAttribute('aria-label', strTitle);
            input.maxLength = 255;

            const btnOk = document.createElement('button');
            btnOk.type = 'button';
            btnOk.className = 'btn btn-sm btn-primary';
            btnOk.textContent = strOk;

            const btnCancelEl = document.createElement('button');
            btnCancelEl.type = 'button';
            btnCancelEl.className = 'btn btn-sm btn-outline-secondary';
            btnCancelEl.textContent = strCancel;

            form.appendChild(input);
            form.appendChild(btnOk);
            form.appendChild(btnCancelEl);

            let chkGlobal = null;
            if (canManageGlobal) {
                form.classList.add('flex-wrap');

                const chkWrap = document.createElement('div');
                chkWrap.className = 'd-flex align-items-center gap-1 w-100';

                chkGlobal = document.createElement('input');
                chkGlobal.type = 'checkbox';
                chkGlobal.id = 'slms-chk-global';
                chkGlobal.className = 'form-check-input m-0';

                const chkLabel = document.createElement('label');
                chkLabel.htmlFor = 'slms-chk-global';
                chkLabel.className = 'form-check-label small mb-0';
                chkLabel.textContent = strMarkGlobal;

                chkWrap.appendChild(chkGlobal);
                chkWrap.appendChild(chkLabel);
                form.appendChild(chkWrap);
            }

            anchor.insertAdjacentElement('beforebegin', form);
            input.focus();

            btnCancelEl.addEventListener('click', () => form.remove());

            btnOk.addEventListener('click', async() => {
                const name = input.value.trim();
                if (!name) {
                    return;
                }
                const isglobal = chkGlobal && chkGlobal.checked ? 1 : 0;
                form.remove();
                try {
                    await nestedWrites;
                    const parts = [];
                    for (const entry of canvasBlocks) {
                        parts.push(await renderSingleBlockForInsert(entry.blockDef, entry.config));
                    }
                    const content = parts.join('');
                    await saveTemplateAndRefresh(name, content, isglobal);
                    showInlineFeedback(await getString('tpl_saved', 'tiny_studiolms'), 'success');
                    await switchTab(isglobal ? 'global' : 'mine');
                } catch (saveError) {
                    Notification.exception(saveError);
                }
            });

            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    btnOk.click();
                } else if (e.key === 'Escape') {
                    form.remove();
                }
            });
        } catch (error) {
            Notification.exception(error);
        }
    });
};

/**
 * Wire up the export and import buttons in the "mine" tab toolbar.
 *
 * The button names what it will export: the ticked templates, or everything when none is ticked (and, for a site
 * manager, the site templates too). The label follows the ticks, and the grid being drawn again (a tab change, a
 * delete, an import) resets them, so both are watched.
 *
 * @param {boolean} canManageGlobal Whether the user manages the site templates.
 */
const setupImportExportButtons = (canManageGlobal = false) => {
    const btnExport = document.getElementById('slms-btn-export');
    const btnImport = document.getElementById('slms-btn-import');
    const grid = document.getElementById('slms-library-grid');

    const refreshExportLabel = async() => {
        const label = document.getElementById('slms-btn-export-label');
        const hint = document.getElementById('slms-export-hint');
        if (!label || !hint) {
            return;
        }
        const {button, hint: hintKey} = exportTexts(document.querySelectorAll('.slms-tpl-select:checked').length, canManageGlobal);
        label.textContent = await getString(button.key, 'tiny_studiolms', button.param ?? undefined);
        hint.textContent = hintKey ? await getString(hintKey, 'tiny_studiolms') : '';
    };

    if (grid) {
        grid.addEventListener('change', (event) => {
            if (event.target.closest?.('.slms-tpl-select')) {
                refreshExportLabel();
            }
        });
        new MutationObserver(refreshExportLabel).observe(grid, {childList: true});
    }
    refreshExportLabel();

    if (btnExport) {
        btnExport.addEventListener('click', async() => {
            try {
                btnExport.disabled = true;
                const checked = [...document.querySelectorAll('.slms-tpl-select:checked')];
                const ids = checked.map((el) => parseInt(el.dataset.templateid, 10));
                await exportTemplates(ids, 'studiolms-templates.json');
                showInlineFeedback(
                    await getString('export_success', 'tiny_studiolms'),
                    'success'
                );
            } catch (error) {
                Notification.exception(error);
            } finally {
                btnExport.disabled = false;
            }
        });
    }

    if (btnImport) {
        btnImport.addEventListener('click', async() => {
            try {
                btnImport.disabled = true;
                const created = await importTemplatesFromFile();
                if (created.length > 0) {
                    showInlineFeedback(
                        await getString('import_success', 'tiny_studiolms'),
                        'success'
                    );
                    invalidateTabCache('mine', 'global');
                    await switchTab('mine');
                }
            } catch (error) {
                const msgKey = error.message === INVALID_IMPORT_FILE
                    ? 'import_invalid_file'
                    : null;
                if (msgKey) {
                    showInlineFeedback(
                        await getString(msgKey, 'tiny_studiolms'),
                        'danger'
                    );
                } else {
                    Notification.exception(error);
                }
            } finally {
                btnImport.disabled = false;
            }
        });
    }
};

/**
 * Strings of the title above the area under the block's settings, by tab: it names what that area shows.
 */
const LIBRARY_HEADING_STRINGS = {
    'components': 'library_add_heading',
    'widgets': 'tab_widgets',
    'presets': 'tab_presets',
    'global': 'tab_official',
    'mine': 'tab_mine',
    'favourites': 'tab_favourites',
    'ai-block': 'tab_ai_block',
    'ai-model': 'tab_ai_model',
    'ai-chat': 'tab_ai_chat',
};

/**
 * Name, in the bar above it, what the area under the block's settings is showing.
 *
 * @param {string} tabName Value of the tab's data-slms-tab attribute.
 */
const setLibraryHeading = async(tabName) => {
    const title = document.getElementById('slms-library-heading-text');
    if (title) {
        title.textContent = await getString(LIBRARY_HEADING_STRINGS[tabName] ?? 'library_add_heading', 'tiny_studiolms');
    }
};

// -----------------------------------------
// POPUP MANAGER
// -----------------------------------------

export const PopupManager = {
    closeAll: () => {
        const panel = document.getElementById('slms-properties-panel');
        const content = document.getElementById('slms-properties-content');
        const grid = document.getElementById('slms-library-grid');
        const heading = document.getElementById('slms-library-heading');
        const feedback = document.getElementById('slms-feedback-area');
        const tabToolbar = document.getElementById('slms-tab-toolbar');

        document.querySelectorAll('.slms-toolbar-btn.active').forEach(b => b.classList.remove('active'));

        if (panel) {
            panel.classList.add('d-none');
        }
        if (content) {
            content.innerHTML = '';
        }
        if (grid) {
            grid.classList.remove('d-none');
        }
        if (heading) {
            heading.classList.add('d-none');
        }
        // Nothing to split once no block's settings are open.
        const sidebar = document.getElementById('slms-sidebar');
        if (sidebar) {
            sidebar.classList.remove('slms-split-on');
        }
        if (feedback) {
            feedback.classList.remove('d-none');
        }
        if (tabToolbar) {
            const activeTabEl = document.querySelector('[data-slms-tab].active');
            const activeTab = activeTabEl ? activeTabEl.getAttribute('data-slms-tab') : '';
            tabToolbar.classList.toggle('d-none', activeTab !== 'mine');
        }
    },
    open: async(btnElement, templateName, templateData, setupListeners) => {
        const panel = document.getElementById('slms-properties-panel');
        const content = document.getElementById('slms-properties-content');
        const grid = document.getElementById('slms-library-grid');
        const heading = document.getElementById('slms-library-heading');

        if (!panel || !content) {
            return;
        }

        content.innerHTML = '';

        // What the current tab shows (the component list, the templates, the AI form) stays under the block's
        // settings, so the author can edit one block and carry on in the same tab without going back to it.
        if (grid) {
            grid.classList.remove('d-none');
        }
        if (heading) {
            heading.classList.remove('d-none');
        }
        const activeTab = document.querySelector('[data-slms-tab].active');
        await setLibraryHeading(activeTab ? activeTab.getAttribute('data-slms-tab') : 'components');
        const sidebar = document.getElementById('slms-sidebar');
        if (sidebar) {
            sidebar.classList.add('slms-split-on');
        }

        try {
            const {html, js} = await Templates.renderForPromise(templateName, templateData);
            Templates.replaceNodeContents(content, html, js);
            panel.classList.remove('d-none');

            document.querySelectorAll('.slms-toolbar-btn.active').forEach(b => b.classList.remove('active'));
            if (btnElement) {
                btnElement.classList.add('active');
            }

            if (setupListeners) {
                setupListeners(content);
            }
        } catch (error) {
            Notification.exception(error);
        }
    }
};
