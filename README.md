# Dictionary Game

The game master saves the real definition and word, texts players a sign-in link, sends the word once they have signed in with their names, then reads the submissions out shuffled with the real one. Names show beside each submission on the game master screen only.

Deploy (Netlify project `dictionary-game-night` already exists):

    npm install
    npx netlify-cli deploy --prod --site 5672967a-007b-466b-ae35-6b48117cb93b

- `public/index.html` host and player screens
- `words.txt` the word library (744 cards in 17 categories); run `python3 build-words.py` after editing to regenerate `public/words.json`
- `netlify/functions/api.mts` API, stored in Netlify Blobs
