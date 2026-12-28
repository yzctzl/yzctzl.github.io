// Refined low-saturation editorial ink Shiki themes (light & dark)
// Restrained against pure white/obsidian surfaces, yet clearly distinct for long-form code reading.

export const monoEditorialLight = {
  name: 'mono-editorial-light',
  type: 'light',
  colors: {
    'editor.background': '#F6F6F7',
    'editor.foreground': '#1F1F24',
  },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment', 'string.comment'],
      settings: { foreground: '#8A8A94', fontStyle: 'italic' },
    },
    {
      scope: [
        'keyword',
        'storage',
        'storage.type',
        'storage.modifier',
        'keyword.control',
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.other',
        'meta.preprocessor',
        'entity.name.function.preprocessor',
      ],
      settings: { foreground: '#9B2335', fontStyle: 'bold' },
    },
    {
      scope: [
        'string',
        'string.quoted',
        'string.template',
        'punctuation.definition.string',
        'meta.embedded.assembly',
      ],
      settings: { foreground: '#216E4E' },
    },
    {
      scope: [
        'constant.numeric',
        'constant.language',
        'constant.character',
        'constant.other',
        'variable.other.constant',
      ],
      settings: { foreground: '#A6520F' },
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'meta.function-call',
        'entity.name.method',
      ],
      settings: { foreground: '#1A5390' },
    },
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'entity.name.struct',
        'entity.name.namespace',
        'support.type',
        'support.class',
        'entity.name.tag',
      ],
      settings: { foreground: '#693E96' },
    },
    {
      scope: [
        'entity.other.attribute-name',
        'variable.parameter',
        'variable.other.property',
        'support.type.property-name',
        'meta.object-literal.key',
      ],
      settings: { foreground: '#3F5568' },
    },
    {
      scope: ['variable', 'identifier', 'source'],
      settings: { foreground: '#1F1F24' },
    },
    {
      scope: ['punctuation', 'keyword.operator', 'meta.brace'],
      settings: { foreground: '#686872' },
    },
    {
      scope: ['markup.inserted', 'diff.inserted'],
      settings: { foreground: '#216E4E' },
    },
    {
      scope: ['markup.deleted', 'diff.deleted'],
      settings: { foreground: '#9B2335' },
    },
    {
      scope: ['markup.heading', 'entity.name.section'],
      settings: { foreground: '#111111', fontStyle: 'bold' },
    },
  ],
};

export const monoEditorialDark = {
  name: 'mono-editorial-dark',
  type: 'dark',
  colors: {
    'editor.background': '#141415',
    'editor.foreground': '#E6E6EA',
  },
  tokenColors: [
    {
      scope: ['comment', 'punctuation.definition.comment', 'string.comment'],
      settings: { foreground: '#767680', fontStyle: 'italic' },
    },
    {
      scope: [
        'keyword',
        'storage',
        'storage.type',
        'storage.modifier',
        'keyword.control',
        'keyword.operator.new',
        'keyword.operator.expression',
        'keyword.other',
        'meta.preprocessor',
        'entity.name.function.preprocessor',
      ],
      settings: { foreground: '#E38492', fontStyle: 'bold' },
    },
    {
      scope: [
        'string',
        'string.quoted',
        'string.template',
        'punctuation.definition.string',
      ],
      settings: { foreground: '#7FC4A0' },
    },
    {
      scope: [
        'constant.numeric',
        'constant.language',
        'constant.character',
        'constant.other',
        'variable.other.constant',
      ],
      settings: { foreground: '#E0A86E' },
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'meta.function-call',
        'entity.name.method',
      ],
      settings: { foreground: '#82B4E8' },
    },
    {
      scope: [
        'entity.name.type',
        'entity.name.class',
        'entity.name.struct',
        'entity.name.namespace',
        'support.type',
        'support.class',
        'entity.name.tag',
      ],
      settings: { foreground: '#BEA4E3' },
    },
    {
      scope: [
        'entity.other.attribute-name',
        'variable.parameter',
        'variable.other.property',
        'support.type.property-name',
        'meta.object-literal.key',
      ],
      settings: { foreground: '#B0BECB' },
    },
    {
      scope: ['variable', 'identifier', 'source'],
      settings: { foreground: '#E6E6EA' },
    },
    {
      scope: ['punctuation', 'keyword.operator', 'meta.brace'],
      settings: { foreground: '#8C8C96' },
    },
    {
      scope: ['markup.inserted', 'diff.inserted'],
      settings: { foreground: '#7FC4A0' },
    },
    {
      scope: ['markup.deleted', 'diff.deleted'],
      settings: { foreground: '#E38492' },
    },
    {
      scope: ['markup.heading', 'entity.name.section'],
      settings: { foreground: '#FFFFFF', fontStyle: 'bold' },
    },
  ],
};
