import {
  attributeTagValue,
  combine,
  elementHeader,
  fixedUidSlice,
  rawElement,
  sequence,
  writeDouble,
  writeFloat,
} from './syntheticDicom';

const bytes = (...values: number[]) => new Uint8Array(values);
export const utf8 = (text: string) => new TextEncoder().encode(text);

// ESC $ B designates JIS X 0208, ESC ( B returns to ASCII, as ISO 2022 IR 87
// requires around every run of ideographic or phonetic characters.
const jisX0208 = (...codes: number[]) =>
  bytes(0x1b, 0x24, 0x42, ...codes, 0x1b, 0x28, 0x42);

export const JAPANESE_CHARACTER_SET = 'ISO 2022 IR 6\\ISO 2022 IR 87';

export const JAPANESE_NAME = 'Yamada^Tarou=山田^太郎=やまだ^たろう';
export const JAPANESE_NAME_BYTES = combine(
  utf8('Yamada^Tarou='),
  jisX0208(0x3b, 0x33, 0x45, 0x44),
  utf8('^'),
  jisX0208(0x42, 0x40, 0x4f, 0x3a),
  utf8('='),
  jisX0208(0x24, 0x64, 0x24, 0x5e, 0x24, 0x40),
  utf8('^'),
  jisX0208(0x24, 0x3f, 0x24, 0x6d, 0x24, 0x26)
);

// ISO 2022 IR 149 carries KS X 1001 in the high half, no escape needed.
export const KOREAN_NAME = 'Hong^Gildong=洪^吉洞=홍^길동';
export const KOREAN_NAME_BYTES = combine(
  utf8('Hong^Gildong='),
  bytes(0xfb, 0xf3),
  utf8('^'),
  bytes(0xd1, 0xce, 0xd4, 0xd7),
  utf8('='),
  bytes(0xc8, 0xab),
  utf8('^'),
  bytes(0xb1, 0xe6, 0xb5, 0xbf)
);

// GB 2312 in the high half. Odd length, so DICOM pads it with a space, which
// the parser strips.
export const CHINESE_NAME = '王^小明';
export const CHINESE_NAME_BYTES = combine(
  bytes(0xcd, 0xf5),
  utf8('^'),
  bytes(0xd0, 0xa1, 0xc3, 0xf7)
);

// 0x81 0x39 0xee 0x39 is a four-byte GB18030 code no two-byte charset reaches.
export const GB18030_NAME = '王^㐀';
export const GB18030_NAME_BYTES = combine(
  bytes(0xcd, 0xf5),
  utf8('^'),
  bytes(0x81, 0x39, 0xee, 0x39)
);

export const UTF8_NAME = 'Wang^Xiaoming=王^小明';
export const UTF8_NAME_BYTES = utf8(UTF8_NAME);

export const LATIN1_NAME = 'Bäcker^Jörg';
export const LATIN1_NAME_BYTES = bytes(
  0x42,
  0xe4,
  0x63,
  0x6b,
  0x65,
  0x72,
  0x5e,
  0x4a,
  0xf6,
  0x72,
  0x67
);

export const KATAKANA_NAME = 'ｱｲｳ^ｴｵ';
export const KATAKANA_NAME_BYTES = bytes(0xb1, 0xb2, 0xb3, 0x5e, 0xb4, 0xb5);

// Half width katakana and JIS X 0208 runs in one value, which ISO 2022 allows
// and no single decoder covers.
export const MIXED_JIS_NAME = 'ﾔﾏﾀﾞ^ﾀﾛｳ=山田^太郎';
export const MIXED_JIS_NAME_BYTES = combine(
  bytes(0xd4, 0xcf, 0xc0, 0xde),
  utf8('^'),
  bytes(0xc0, 0xdb, 0xb3),
  utf8('='),
  jisX0208(0x3b, 0x33, 0x45, 0x44),
  utf8('^'),
  jisX0208(0x42, 0x40, 0x4f, 0x3a)
);

/**
 * Elements the named writers cannot emit: a binary buffer VR, an attribute tag,
 * binary floats, and the private elements every clinical vendor writes. Tags
 * sort after (0028,1053) so the data set stays ascending.
 */
export const MIXED_VR_ELEMENTS = [
  // (0028,2000) ICC Profile, OB.
  rawElement(0x0028, 0x2000, 'OB', new Uint8Array(8).fill(0x7f)),
  // (0028,9445) is FL in the dictionary; written UN, as a vendor would.
  rawElement(0x0028, 0x9445, 'UN', bytes(0x01, 0x02, 0x03, 0x04)),
  // Odd groups, which every clinical vendor writes and GDCM never reports.
  rawElement(0x0029, 0x0010, 'LO', utf8('SIEMENS CSA HEADER  ')),
  rawElement(0x0029, 0x1010, 'OB', new Uint8Array(6).fill(0x41)),
  rawElement(0x0029, 0x1020, 'UN', new Uint8Array(4).fill(0x02)),
  rawElement(0x0009, 0x1001, 'SH', utf8('GEPRIV  ')),
  // (0018,9087) Diffusion b-value FD, (0018,9089) gradient orientation FD x 3.
  rawElement(0x0018, 0x9087, 'FD', writeDouble(1234567)),
  rawElement(0x0018, 0x9089, 'FD', writeDouble(3, 0.000012345678, -0.1 - 0.2)),
  // (0028,9459) LUT Frame Range, FL.
  rawElement(0x0028, 0x9459, 'FL', writeFloat(-2.5, 1e-30)),
  // (0028,0009) Frame Increment Pointer, AT, single and multi valued.
  rawElement(0x0028, 0x0009, 'AT', attributeTagValue(0x0018, 0x10ab)),
  rawElement(
    0x0028,
    0x000a,
    'AT',
    combine(
      attributeTagValue(0x0018, 0x1063),
      attributeTagValue(0x0028, 0x00ff)
    )
  ),
];

/**
 * Shared Functional Groups whose Pixel Measures item holds a Pixel Spacing
 * that declares more bytes than the item has, while every enclosing length is
 * right. Sorts after (0028,1053).
 */
export const UNREADABLE_PIXEL_MEASURES = sequence(0x5200, 0x9229, [
  sequence(0x0028, 0x9110, [
    combine(elementHeader(0x0028, 0x0030, 'DS', 64), utf8('0.5\\0.5 ')),
  ]),
]);

export const buildSlice = fixedUidSlice('1.2.826.0.1.3680043.10.999');
