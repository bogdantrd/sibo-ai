# Jurnal modificări — Sibo-AI

## Regulile de bază ale sistemului
- **Ton e-mail / ciorne:** obligatoriu „dvs.” (pe site rămâne permis „tu”).
- **Beneficiari existenți:** identificare prin cod în contact sau etichete/istoric de beneficiar; răspuns prin SiboGPT (*copy-paste*) sau fallback Gemini pe „dvs.”, cu aplicarea etichetelor lipsă.
- **Potențiali clienți (`not_beneficiary`):**
  - Întrebări de preț, predare, tipuri de proiecte (`IS`, `IT`, `PdC`, `B-PdC`, `CTgaz` sau proiecte neexecutate precum ventilări/pereți/tavan), disponibilitate/începere sau procedură/plată -> SiboGPT.
  - Întrebări tehnice / de proiectare fără aceste subiecte -> ciornă `Nu putem onora cererea dvs.` (fără formule de scuze) și eticheta `Nu•client`.

---

## 2026-12-15 — index.js (integrare potențiali clienți + reparații ciornă/subiect)
- **Ce am adăugat:**
  - `handleNonBeneficiaryThread` pentru separarea potențialilor clienți de beneficiarii existenți.
  - `isPriceOrLogisticsProspectQuestion` și `hasAnyQuestionOrRequest` pentru filtrarea întrebărilor eligibile de preț/logistică.
  - `NON_ELIGIBLE_PROSPECT_REPLY` (`Nu putem onora cererea dvs.`) și eticheta `NON_CLIENT_LABEL` (`Nu•client`) pe ramura de refuz.
  - `repairMojibake`, `buildReplySubject` și `saveThreadReplyDraft`.
- **Ce am modificat:**
  - Ramura `not_beneficiary` nu mai întoarce `SKIP` mut pentru întrebări relevante.
  - Pregătirea ciornelor pasează datele de fir (`threadId`, subiect curat, antete de răspuns) și repară caracterele UTF-8/Latin-1 corupte (`OfertÄƒ` -> `Ofertă`).
- **Ce funcționează bine:**
  - Endpointul WordPress / SiboGPT răspunde la ping și la întrebările eligibile de preț/proiect/logistică (inclusiv întrebarea despre costul unui proiect de ventilare pentru 150 mp).
  - Codul a fost închis complet după eroarea `SyntaxError: Missing } in template expression`.
- **Ce nu merge / ce lipsește / de verificat:**
  - Verificat în `gmail.js` (`upsertTechnicalDraft`) dacă ciorna se leagă efectiv ca răspuns în același fir (`threadId`) și nu creează un fir nou.
  - Rulat test pe un mesaj strict tehnic / de proiectare de la un non-beneficiar (fără cuvinte de preț/logistică) ca să confirmăm ciorna `Nu putem onora cererea dvs.` și aplicarea etichetei `Nu•client`.
  - Adăugat ulterior filtre dedicate pentru faza de proiect / amplasare (distribuitor parter/etaj, colț centrală, coloane) pe măsură ce le definim.

---

## Șablon pentru următoarea intrare
## AAAA-LL-ZZ — [fișier / funcție / test]
- **Ce am adăugat:** 
- **Ce am modificat:** 
- **Ce funcționează bine:** 
- **Ce nu merge / ce lipsește:**
