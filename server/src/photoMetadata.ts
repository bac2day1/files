import { ExifTool } from 'exiftool-vendored';
import { isVideo } from './kinds.js';
import { HttpError, extOf } from './paths.js';

const readable = new Set(['jpeg', 'jpg', 'png', 'webp', 'avif', 'heic', 'heif', 'gif']);
const fields = [
  'DateTimeOriginal', 'OffsetTimeOriginal', 'CreateDate', 'Make', 'Model', 'LensModel', 'FocalLength',
  'ExposureTime', 'FNumber', 'ISO', 'GPSLatitude#', 'GPSLongitude#', 'GPSLatitudeRef#', 'GPSLongitudeRef#',
  'GPSAltitude', 'Location', 'City', 'State', 'Country', 'Artist', 'Copyright', 'Title', 'Description',
  'ImageDescription', 'Caption-Abstract', 'XMP-dc:Subject', 'IPTC:Keywords', 'ImageWidth', 'ImageHeight',
];

export const canTag = (name: string) => readable.has(extOf(name));

function keywords(raw: Record<string, unknown>) {
  return [...new Set([raw.Subject, raw.Keywords].flat().filter((s): s is string => typeof s === 'string' && !!s.trim()))];
}

async function nearestCity(gps: string) {
  const [lat, lon] = gps.split(',').map(Number);
  if (lat === undefined || lon === undefined || Math.abs(lat) > 90 || Math.abs(lon) > 180) return '';
  const { default: cities } = await import('cities.json', { with: { type: 'json' } });
  const rad = Math.PI / 180;
  const cos = Math.cos(lat * rad);
  let best = Infinity, name = '';
  for (const city of cities) {
    const latitude = Number(city.lat);
    const distance = Math.sin((latitude - lat) * rad / 2) ** 2 +
      cos * Math.cos(latitude * rad) * Math.sin((Number(city.lng) - lon) * rad / 2) ** 2;
    if (distance < best) {
      best = distance;
      name = city.name;
    }
  }
  return name;
}

function namePart(text: string) {
  return text.normalize('NFC').replace(/[\x00-\x1f<>:"|?*\\/]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[.,\s-]+|[.,;!\s-]+$/g, '');
}

export class PhotoMetadata {
  private pool?: ExifTool;

  private get tool() {
    return this.pool ??= new ExifTool({ maxProcs: 1, taskRetries: 0 });
  }

  async close() {
    await this.pool?.end();
  }

  async tags(file: string) {
    if (!canTag(file)) return [];
    return keywords(await this.tool.readRaw(file, { readArgs: ['-XMP-dc:Subject', '-IPTC:Keywords'] }));
  }

  async writeTags(file: string, tags: string[]) {
    await this.tool.write(file, { Subject: tags.length ? tags : null }, { writeArgs: ['-overwrite_original', '-IPTC:Keywords='] });
    const stored = await this.tags(file);
    if (stored.length !== tags.length || tags.some((tag) => !stored.includes(tag))) throw new HttpError(422, 'This format could not store those tags.');
  }

  async dateTaken(file: string) {
    if (!canTag(file) && !isVideo(file)) return null;
    // Use the camera's calendar day, not UTC, the digitization date or the file timestamp.
    const raw = await this.tool.readRaw(file, { readArgs: ['-DateTimeOriginal'] });
    const day = /^(\d{4})[:-](\d\d)[:-](\d\d)(?=[ T]|$)/.exec(String(raw.DateTimeOriginal ?? ''));
    if (!day || day[1] === '0000') return null;
    const iso = `${day[1]}-${day[2]}-${day[3]}`;
    const date = new Date(`${iso}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(iso)) return null;
    return iso.replaceAll('-', '.');
  }

  async quickName(file: string, mtime: Date, draft?: string) {
    const details = await this.read(file, file);
    const date = details.Taken?.match(/^(\d{4})-(\d\d)-(\d\d)/)?.[0] ?? mtime.toISOString().slice(0, 10);
    const city = details.City || (details.GPS ? await nearestCity(details.GPS) : '');
    const caption = (draft && (await this.read(draft, draft)).Description) || details.Description || details.Title || '';
    const words = namePart(caption).split(/\s+/).slice(0, 6).join(' ');
    const stem = [date.replaceAll('-', '.'), namePart(city), namePart(words)].filter(Boolean).join(' - ');
    const extension = file.slice(file.lastIndexOf('.'));
    let shortened = '';
    for (const char of stem) {
      if (Buffer.byteLength(shortened + char + extension) > 190) break;
      shortened += char;
    }
    return namePart(shortened) + extension;
  }

  async read(file: string, name: string) {
    if (!readable.has(extOf(name))) return {};
    const raw: Record<string, unknown> = await this.tool.readRaw(file, { readArgs: fields.map((key) => `-${key}`) });
    const value = (key: string) => {
      const v = raw[key];
      if (typeof v === 'string' || typeof v === 'number') return String(v).trim().slice(0, 2000);
      if (Array.isArray(v)) return v.filter((s) => typeof s === 'string').join(', ').slice(0, 2000);
      return '';
    };
    const coordinate = (key: string, negative: string) => {
      const n = Number(raw[key]);
      if (raw[key] == null || !Number.isFinite(n)) return '';
      return (raw[key + 'Ref'] === negative ? -Math.abs(n) : n).toFixed(6);
    };
    const lat = coordinate('GPSLatitude', 'S');
    const lon = coordinate('GPSLongitude', 'W');
    const date = (value('DateTimeOriginal') || value('CreateDate')).replace(/^(\d{4}):(\d\d):/, '$1-$2-');
    const offset = date.match(/(?:[+-]\d\d:\d\d|Z)$/)?.[0];
    const details = {
      Taken: offset ? `${date.slice(0, -offset.length).trim()} ${offset}` : [date, date && value('OffsetTimeOriginal')].filter(Boolean).join(' '),
      City: value('City'),
      Location: ['Location', 'State', 'Country'].map(value).filter(Boolean).join(', '),
      GPS: lat && lon && `${lat}, ${lon}`,
      Altitude: value('GPSAltitude'),
      Device: [value('Make'), value('Model')].filter(Boolean).join(' '),
      Lens: value('LensModel'),
      Exposure: [value('FocalLength'), value('FNumber') && `f/${value('FNumber')}`, value('ExposureTime') && `${value('ExposureTime')} s`, value('ISO') && `ISO ${value('ISO')}`].filter(Boolean).join(' · '),
      Pixels: value('ImageWidth') && value('ImageHeight') && `${value('ImageWidth')} × ${value('ImageHeight')}`,
      Title: value('Title'),
      Description: value('Description') || value('ImageDescription') || value('Caption-Abstract'),
      Keywords: keywords(raw).join(', '),
      Artist: value('Artist'),
      Copyright: value('Copyright'),
    };
    return Object.fromEntries(Object.entries(details).filter(([, v]) => v));
  }

  async copy(source: string, file: string, description?: string) {
    if (extOf(file) === 'gif') {
      const tags = await this.tags(source);
      if (tags.length) await this.writeTags(file, tags);
      if (description) {
        const original = (await this.read(file, file)).Description;
        const text = original ? `${original}\n${description}` : description;
        await this.tool.write(file, { Description: text, ImageDescription: text }, { writeArgs: ['-overwrite_original'] });
      }
      return;
    }
    if (readable.has(extOf(source))) {
      // Pixels are already rotated and resized. Never reintroduce the old embedded preview after a cutout.
      // Combine copied tags and any new description in one exiftool pass to avoid rewriting large outputs twice.
      const tags: Record<string, string> = {};
      const writeArgs = [
        '-overwrite_original', '-TagsFromFile', source, '-EXIF:all', '-IPTC:all', '-XMP:all',
        '--IFD1:all', '--PreviewImage', '--ThumbnailImage', '--JpgFromRaw', '--OtherImage', '--Thumbnails',
        '--Orientation', '--ImageWidth', '--ImageHeight', '--ExifImageWidth', '--ExifImageHeight',
        '--XResolution', '--YResolution', '--ResolutionUnit', '--ColorSpace',
      ];
      if (description) {
        const original = (await this.read(source, source)).Description;
        const text = original ? `${original}\n${description}` : description;
        tags.Description = text;
        tags.ImageDescription = text;
        writeArgs.push('--Description', '--ImageDescription', '--Caption-Abstract');
      }
      await this.tool.write(file, tags, { writeArgs });
      return;
    }
    if (description) {
      await this.tool.write(file, { Description: description, ImageDescription: description }, { writeArgs: ['-overwrite_original'] });
    }
  }
}
