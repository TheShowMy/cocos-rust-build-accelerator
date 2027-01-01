'use strict';

const version = typeof Editor !== 'undefined' && Editor.App?.version;
const config = () => ({
    hooks: './hooks',
    options: {
        enabled: {
            label: '图集与脚本加速',
            description: version === '3.5.2'
                ? 'Creator 3.5.2。支持 Debug 和 Release 构建。取消勾选使用 Creator 原流程。'
                : 'Creator 3.8.8。加速公共构建步骤，平台适配由 Creator 执行。取消勾选使用 Creator 原流程。',
            default: version === '3.8.8',
            render: { ui: 'ui-checkbox' },
        },
    },
});

exports.configs = version === '3.5.2' ? {
    'web-mobile': config(),
    wechatgame: config(),
    'web-desktop': config(),
    'bytedance-mini-game': config(),
} : version === '3.8.8' ? { '*': config() } : {};
