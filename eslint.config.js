import pionxzh from '@pionxzh/eslint-config'

export default pionxzh(
    {
        typescript: true,
        react: true,
        vue: false,
        yaml: false,
        // dist is ignored by the preset; dist-extension is a build output too.
        ignores: ['*.md', '.release-please-manifest.json', 'dist-extension'],
    },
    {
        rules: {
            'no-alert': 'off',
            'ts/ban-types': 'off',
            'node/prefer-global/process': 'off',
        },
    },
)
