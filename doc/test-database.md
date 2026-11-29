# Base de test (`DB_TEST`)

`wrangler.toml` déclare deux bases D1 :

| Binding | Base | Usage |
| --- | --- | --- |
| `DB` | `minecard-db` | production |
| `DB_TEST` | `minecard-db-test` | données jetables de test |

Le worker choisit `DB_TEST` quand la requête porte l'en-tête :

```http
X-Minecard-Env: test
```

Sans cet en-tête, tout passe par `DB`. Le choix ne demande aucun secret : la base de test ne doit
contenir que des données jetables. Si le binding `DB_TEST` manque, la requête répond `503` avec
`code: "no_test_db"`.

## Préparer la base locale

```bash
cd C:\Users\mythm\source\repos\minecard.backend
for file in sql/schema/*.sql; do
  npx wrangler d1 execute minecard-db-test --file="$file" --local
done
npx wrangler dev --local
```

## Lancer les tests live sur `DB_TEST`

Le script envoie automatiquement l'en-tête avec `--test-db` (ou `LIVE_TEST_DB=1`) :

```bash
node test/live/worker.live.mjs --url=http://127.0.0.1:8787 --test-db --prefix=TESTUSERBDD
```

Le message de nettoyage pointe alors sur `minecard-db-test` au lieu de `minecard-db`.

## Base distante

Après avoir créé la base et appliqué le schéma avec `--remote`, déployez le worker, puis :

```bash
node test/live/worker.live.mjs \
  --url=https://minecard-backend.jordanmorindev.workers.dev \
  --test-db --prefix=TESTUSERBDD
```

Les comptes créés restent marqués `TESTUSERBDD` et peuvent être supprimés avec le script de
nettoyage indiqué à la fin du test.
