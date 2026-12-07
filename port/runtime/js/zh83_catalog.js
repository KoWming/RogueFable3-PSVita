/* M83: display strings only. Loaded before Phaser; the original game's dictionary
 * may be loaded later. Never translate or rewrite the underlying game records. */
var rf83Catalog83 = (function () {
    'use strict';
    var owns = Object.prototype.hasOwnProperty;
    // Standalone labels (the source dictionary has several of these only as line fragments).
    var labels = {
        'Reflective': '反射', '- Flying': '- 飞行', '- Life Saving': '- 复活',
        '- Telepathic': '- 心灵感应', '[PLACEHOLDER] 谢谢你救了我!': '谢谢你救了我！',
        'Weapon': '武器', 'Projectiles': '投射武器', 'Armor': '护甲', 'Shield': '盾牌',
        'Ring': '戒指', 'Wand': '魔杖', 'Potion': '药水', 'Scroll': '卷轴',
        'Food': '食物', 'Book': '书籍', 'Charges:': '充能:',
        // M92: R descends on DownStairs, L ascends on UpStairs; HUD arrows also work while standing on them.
        'Use s or > to descend stairs': '站在下楼梯时按 R 或点按 > 下一层', '按 s 或 > 下楼': '站在下楼梯时按 R 或点按 > 下一层',
        'Use s or < to ascend stairs': '站在上楼梯时按 L 或点按 < 上一层', '按 s 或 < 上楼': '站在上楼梯时按 L 或点按 < 上一层',
        '在楼梯上按下s或者>下楼，': '点按地图上的楼梯可前往。', '在楼梯上按下s或者<上楼，': '点按地图上的楼梯可前往。',
        '你也可以在发现楼梯后按>快速下楼。': '站在下楼梯上时，按 R 或点按 > 下一层。',
        '你也可以在发现楼梯后按<快速上楼。': '站在上楼梯上时，按 L 或点按 < 上一层。',
        '快捷键: >': '快捷键: R',
        '快捷键: <': '快捷键: L',
        '发现楼梯后也可以按 > 自动走到楼梯处并下楼': '站在下楼梯上时，按 R 或点按 > 下一层。',
        '发现楼梯后也可以按 < 自动走到楼梯处并上楼': '站在上楼梯上时，按 L 或点按 < 上一层。',
        '使用 < 或 > 键下楼或单击界面上的按钮。': '站在下楼梯时按 R 下一层，站在上楼梯时按 L 上一层，或点按界面上的按钮。'
    };
    function exact(s) {
        if (owns.call(labels, s)) return labels[s];
        // Do not call translator.translate: the display boundary itself can call us.
        if (typeof dic !== 'undefined' && dic && owns.call(dic, s) && typeof dic[s] === 'string' && dic[s]) return dic[s];
        return null;
    }
    // A complete, known display name (or an already translated one) in a known slot.
    // Never replace an English token found somewhere inside arbitrary prose or a longer ID.
    function name(s) {
        var t = exact(s);
        if (t !== null) return t;
        return /^[\u3400-\u9fff·]+$/.test(s) ? s : null;
    }
    function item(s) {
        var m = /^(?:([+-]\d+) )?(.+?)(?: x (\d+))?$/.exec(s);
        if (!m) return null;
        var n = name(m[2]);
        return n === null ? null : (m[1] ? m[1] + ' ' : '') + n + (m[3] ? ' × ' + m[3] : '');
    }
    function line(s) {
        if (!/[A-Za-z]/.test(s)) return owns.call(labels, s) ? labels[s] : s;
        var t = exact(s), m, n;
        if (t !== null) return t;
        // getStatDesc indexes the resistance table by a negative value for a vulnerability.
        // The original NaN contains no magnitude; keep the effect, don't invent a percentage.
        m = /^使你有机会抵抗NaN%点(火焰|冰冻|电击|毒)伤害。$/.exec(s);
        if (m) return '抗性为负，受到的' + m[1] + '伤害增加。';
        // Selected stat labels have an opening bracket; the closing bracket is in the value column.
        m = /^\[(Fire:|Cold:|Storm:|Toxic:)$/.exec(s);
        if (m && (n = exact(m[1])) !== null) return '[' + n;
        // Elite NPC: character.name = npcClassType.name + ' ' + npcType.name.
        m = /^(Blinking|Fast|Regenerating|Spiny|Strong|Tough) (.+)$/.exec(s);
        if (m && (n = name(m[2])) !== null && (t = exact(m[1])) !== null) return t + '的' + n;
        // Numbered use-menu labels. Keep slot/mod/stack numbers intact.
        m = /^(\[\d+\] )(.+)$/.exec(s);
        if (m && (n = item(m[2])) !== null) return m[1] + n;
        m = /^Charges: (\d+\/\d+)$/.exec(s);
        if (m) return '充能: ' + m[1];
        m = /^(.+) charged$/.exec(s);
        if (m && (n = name(m[1])) !== null) return n + '已恢复一次充能';
        // Status durations, attribute values/preview deltas and floor numbers.
        m = /^([A-Za-z][A-Za-z ]*):([ \t]*[+\-\d./%\[\] :>]*?)$/.exec(s);
        if (m && (n = exact(m[1])) !== null) return n + ':' + m[2];
        t = item(s);
        return t === null ? s : t;
    }
    return function rf83Catalog83(s) {
        if (typeof s !== 'string' || (!/[A-Za-z]/.test(s) && s.indexOf('发现楼梯后') < 0 && s.indexOf('快捷键:') < 0 && s.indexOf('使用 < 或 >') < 0)) return s;
        // A tooltip can contain several independently composed labels. Preserve line endings.
        return /[\r\n]/.test(s) ? s.replace(/[^\r\n]+/g, line) : line(s);
    };
}());
