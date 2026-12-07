/* Display copy only. Load before Phaser; consult the game dictionary at CALL time.
 * Do not install this function as translator.getText: names are also game/save keys.
 */
var rf83Messages83 = (function () {
    'use strict';
    var labels = {
        'Poisoned': '中毒', 'Reflective': '反射', 'Stats': '属性', 'STATE': '状态',
        '- Flying': '- 飞行', '- Telepathic': '- 心灵感应', '- Life Saving': '- 复活',
        'Transfer': '转移', 'Weapon': '武器', 'Projectiles': '投射物', 'Armor': '护甲',
        'Shield': '盾牌', 'Ring': '戒指', 'Wand': '魔杖', 'Potion': '药水', 'Scroll': '卷轴',
        'Food': '食物', 'Book': '法术书', 'All': '全部', 'Challenge': '挑战',
        '[PLACEHOLDER] 谢谢你救了我!': '谢谢你救了我！', 'Invalid Date': '日期未知'
    };
    var own = Object.prototype.hasOwnProperty;
    var days = {Sun: '日', Mon: '一', Tue: '二', Wed: '三', Thu: '四', Fri: '五', Sat: '六'};
    var months = {Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
                  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12};

    function exact(s) {
        if (own.call(labels, s)) return labels[s];
        if (typeof dic === 'object' && dic && own.call(dic, s) && typeof dic[s] === 'string' && dic[s]) return dic[s];
        return s;
    }
    // Called for a name occupying a known display slot, never on isolated words in prose.
    function name(s) {
        var t = exact(s);
        if (t === s && typeof rf83Catalog83 === 'function') t = rf83Catalog83(s);
        return typeof t === 'string' && t ? t : s;
    }
    function gear(s) {
        var m = /^([+-]\d+ )?(.+?)(?: x (\d+))?$/.exec(s);
        if (!m) return s;
        var translated = name(m[2]);
        if (translated === m[2] && !/[\u3400-\u9fff]/.test(translated)) return s;
        return (m[1] || '') + translated + (m[3] ? ' × ' + m[3] : '');
    }

    // src/menu/menu-class.js wraps at spaces *before* setText, sometimes inside the date
    // or its heading. Rejoin only these complete, identifiable soft-wrapped phrases.
    var dateForm = '(?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+(\\d{1,2})\\s+(\\d{4})|Invalid Date)';
    var dates = new RegExp('(^|\\n)(?:(Daily\\s+Challenge\\s+Complete\\s+for:|开始每日挑战:)\\s+)?' + dateForm + '(?= *(?:- 每日挑战)?[:：]?(?:\\n|$))', 'g');
    function dateText(match, bol, heading, day, month, date, year) {
        var prefix = heading ? (heading.charAt(0) === 'D' ? '已完成每日挑战：' : '开始每日挑战：') : '';
        return bol + prefix + (day ? year + '年' + months[month] + '月' + Number(date) + '日（周' + days[day] + '）' : '日期未知');
    }
    function challenge(match, bol, n) { return bol + '连续完成' + n + '次每日挑战。'; }

    function line(s) {
        if (!/[A-Za-z]/.test(s)) return s;
        var t = exact(s), m;
        if (t !== s) return t;
        // HUD.refreshDebugText concatenates the labels before rendering. The upstream
        // `+ game.time.fps || '--'` can produce the literal 'undefined' during startup.
        if ((m = /^X: (-?\d+)，Y: (-?\d+)，T: (\d+)，FPS: (\d+(?:\.\d+)?|--|undefined)$/.exec(s))) {
            return '坐标 ' + m[1] + ',' + m[2] + '  回合 ' + m[3] + '  帧率 ' + (m[4] === 'undefined' ? '--' : m[4]);
        }
        // Merchant prices and item names. A charged popup means a charge was gained, not spent.
        if ((m = /^(Buy|Sell): (.+)$/.exec(s))) return (m[1] === 'Buy' ? '购买：' : '出售：') + gear(m[2]);
        if ((m = /^(Cost: |I'll give you )(\d+(?:\.\d+)?) Gold( Each)?$/.exec(s))) {
            return (m[1] === 'Cost: ' ? '售价：' : '收购价：') + (m[3] ? '每件' : '') + m[2] + '金币';
        }
        if ((m = /^(.+) charged$/.exec(s))) {
            t = name(m[1]);
            return t !== m[1] || /[\u3400-\u9fff]/.test(t) ? t + '已充能' : s;
        }
        if ((m = /^Crit (-\d+)$/.exec(s))) return '暴击 ' + m[1];
        if ((m = /^REST (\d+)$/.exec(s))) return '休息 ' + m[1] + ' 回合';
        if ((m = /^([+-]\d+) (Max HP|Max MP|Skill Points?|Talent Points?|Str|Dex|Int)$/.exec(s))) {
            return m[1] + ' ' + ({'Max HP': '最大生命值', 'Max MP': '最大法力值', 'Str': '力量', 'Dex': '敏捷', 'Int': '智力'}[m[2]] || (m[2].charAt(0) === 'S' ? '技能点' : '天赋点'));
        }
        if ((m = /^Best Win Time: (\d+:\d\d)$/.exec(s))) return '最佳通关时间：' + m[1];
        if ((m = /^Fastest [Ww]in Time: (\d+:\d\d)$/.exec(s))) return '最快通关时间：' + m[1];
        if ((m = /^((?:最佳连胜次数: \d+|最快通关时间: \d+:\d\d) - )(.+)$/.exec(s))) return m[1] + name(m[2]);
        if ((m = /^\[(Fire|Cold|Storm|Toxic):$/.exec(s))) return '[' + exact(m[1] + ':');
        if ((m = /^(发现 |已附魔：|腐蚀了 |学习 |精通 )(.+?)(\d*|!)$/.exec(s))) return m[1] + name(m[2]) + m[3];
        if ((m = /^([+-]\d+ )(.+)( 点技能)$/.exec(s))) return m[1] + name(m[2]) + m[3];
        if ((m = /^(.+)( 点可用| 开| 关)$/.exec(s))) return name(m[1]) + m[2];
        // Status duration and name headings; never translate arbitrary colon-delimited prose.
        if ((m = /^([A-Za-z][A-Za-z0-9 ]*?)(:(?: [-+\d][\d./% \[\]>+-]*)?)$/.exec(s))) return name(m[1]) + m[2];
        if ((m = /^([+-]\d+ )?.+ x \d+$/.exec(s)) || /^[+-]\d+ [A-Za-z]/.test(s)) return gear(s);
        if ((m = /^易受(.+)$/.exec(s))) return '易受' + name(m[1]);
        if ((m = /^(.+)耐性$/.exec(s))) return name(m[1]) + '耐性';
        if ((m = /^(你在)(.+?)(的祭坛前祈祷.*)$/.exec(s))) return m[1] + name(m[2]) + m[3];
        // Mixed win/death and legacy-record sentences. Translate only the recognized slots;
        // preserve non-name Chinese text and the record's original punctuation/time separators.
        if (/^(?:你的\s*\d+\s*级|\d+级的|被)/.test(s)) {
            return s.replace(/(级的?)([A-Za-z][A-Za-z ]*?)(?=成功|在|，)/, function (_, p, n) { return p + name(n); })
                    .replace(/(在)([A-Za-z][A-Za-z ]*?)(?=\d+层|被|自杀|死掉|摔死|在)/, function (_, p, n) { return p + name(n); })
                    .replace(/(被(?:一只)?)([A-Za-z][A-Za-z ]*?)(杀死了)/, function (_, p, n, end) { return p + name(n) + end; });
        }
        return name(s);
    }
    return function rf83Messages83(s) {
        if (typeof s !== 'string' || !/[A-Za-z]/.test(s)) return s;
        var t = exact(s);
        if (t !== s) return t;
        if (/\b(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\b|Invalid Date/.test(s)) s = s.replace(dates, dateText);
        if (s.indexOf('Win') !== -1) s = s.replace(/(^|\n)Win\s+(\d+)\s+daily\s+challenges?\s+in\s+a\s+row\.(?=\n|$)/g, challenge);
        return s.indexOf('\n') === -1 ? line(s) : s.split('\n').map(line).join('\n');
    };
}());
