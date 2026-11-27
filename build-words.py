import json, sys
cat=None; out=[]; seen={}
for ln in open('words.txt', encoding='utf-8'):
    ln=ln.strip()
    if not ln: continue
    if ln.startswith('#'): cat=ln[1:].strip(); continue
    w,p,d=ln.split('|',2)
    if w in seen: sys.exit(f'duplicate: {w} ({seen[w]} / {cat})')
    seen[w]=cat; out.append({'w':w,'p':p,'d':d,'c':cat})
json.dump(out, open('public/words.json','w',encoding='utf-8'), ensure_ascii=False, separators=(',',':'))
from collections import Counter
print(len(out), dict(Counter(o['c'] for o in out)))
