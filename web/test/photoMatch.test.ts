import { describe, expect, it } from 'vitest';
import { matchPhotos } from '../src/photoMatch';

const pick = (name: string, folder = '') => ({ file: new File(['x'], name), folder });
const file = (name: string) => ({ name, type: 'file' as const });

describe('matchPhotos', () => {
  it('pairs photos by name across file types, ignoring case', () => {
    const [a, b] = [pick('IMG_1.png'), pick('img_2.JPG')];
    const found = matchPhotos([a, b], [file('IMG_1.heic'), file('IMG_2.jpg'), file('notes.txt')]);
    expect(found.map((m) => [m.upload, m.existing])).toEqual([[a, 'IMG_1.heic'], [b, 'IMG_2.jpg']]);
  });

  it('leaves out folders, non-photos, unclear matches and a photo that is already taken', () => {
    const first = pick('IMG_1.png');
    const found = matchPhotos(
      [pick('IMG_1.png', 'Trip'), pick('a.txt'), pick('b.png'), pick('c.png'), first, pick('IMG_1.webp')],
      [file('a.txt'), file('b.jpg'), file('b.heic'), { name: 'c.jpg', type: 'dir' as const }, file('IMG_1.jpg')],
    );
    expect(found.map((m) => [m.upload.file.name, m.existing])).toEqual([['IMG_1.png', 'IMG_1.jpg']]);
    expect(found[0]!.upload).toBe(first);
  });

  it('lets an exact name win over a different file type', () => {
    const exact = pick('IMG_1.jpg');
    const found = matchPhotos([pick('IMG_1.png'), exact], [file('IMG_1.jpg')]);
    expect(found).toEqual([{ upload: exact, existing: 'IMG_1.jpg' }]);
  });
});
