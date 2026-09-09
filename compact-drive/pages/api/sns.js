/**
 * Endpoint care primeste notificarile SNS de la AWS SES.
 *
 * Proiectul e pe Pages Router, deci fisierul sta la `pages/api/sns.js`.
 * Vercel il publica la https://compactdrive.ro/api/sns
 *
 * Face patru lucruri, toate cerute de specificatie (B.3, B.5):
 *   1. confirma abonamentul, la primul mesaj
 *   2. verifica semnatura fiecarei notificari
 *   3. accepta doar TopicArn-ul asteptat
 *   4. raspunde 200 repede, fara sa proceseze nimic greu
 *
 * Ce NU face: nu proceseaza emailul. Functiile serverless traiesc cateva
 * secunde, iar traducerea unui articol in noua limbi dureaza minute.
 * Endpoint-ul doar confirma primirea; descarcarea din S3 si procesarea se fac
 * separat, de programul care ruleaza in alta parte.
 *
 * Zero dependente noi - foloseste `crypto`, care e inclus in Node.
 */

import { X509Certificate, createVerify } from "crypto";

/**
 * Parserul de corp al lui Next trebuie oprit.
 *
 * SNS trimite notificarile cu `Content-Type: text/plain; charset=UTF-8`, nu cu
 * `application/json`. Next parseaza JSON doar cand vede content-type-ul de
 * JSON; altfel `req.body` ar ajunge un SIR, iar `mesaj.TopicArn` ar fi
 * `undefined` si tot ce urmeaza ar pica cu 403. E capcana numarul unu la SNS pe
 * Pages Router.
 *
 * Asa citim corpul brut si il parsam noi, indiferent ce scrie in content-type.
 *
 * Nu e nevoie de `runtime = "nodejs"` ca in varianta App Router: rutele API din
 * Pages Router ruleaza pe Node implicit, Edge doar daca ceri explicit.
 */
export const config = {
  api: {
    bodyParser: false,
  },
};

const TOPIC_ASTEPTAT =
  process.env.SNS_TOPIC_ARN ||
  "arn:aws:sns:eu-west-1:829816154310:emailuri-sosite";

// Un mesaj SNS are cel mult 256 KB. Peste atat, nu e de la ei - taiem devreme,
// ca sa nu poata cineva sa ne tina functia ocupata trimitand la nesfarsit.
const CORP_MAXIM = 512 * 1024;

// Campurile care intra in sirul semnat, in ordinea ceruta de AWS. Ordinea NU e
// alfabetica din intamplare - asa e definita, si orice abatere strica
// verificarea.
const CAMPURI_SEMNATE = {
  Notification: [
    "Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type",
  ],
  SubscriptionConfirmation: [
    "Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type",
  ],
  UnsubscribeConfirmation: [
    "Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type",
  ],
};

export default async function handler(req, res) {
  // Browserul face GET. Raspunsul 405 e cel corect si e si verificarea noastra
  // ca ruta exista: 405 inseamna ca e la locul ei, 404 ca nu e.
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return raspunde(res, 405, "doar POST");
  }

  let mesaj;
  try {
    mesaj = JSON.parse(await citesteCorpul(req));
  } catch (eroare) {
    return raspunde(res, 400, `corp invalid: ${eroare.message}`);
  }

  // 1. Doar de la subiectul nostru
  if (mesaj.TopicArn !== TOPIC_ASTEPTAT) {
    console.log(`RESPINS: TopicArn strain: ${mesaj.TopicArn}`);
    return raspunde(res, 403, "topic necunoscut");
  }

  // 2. Doar cu semnatura valida
  if (!(await verificaSemnatura(mesaj))) {
    console.log("RESPINS: semnatura invalida");
    return raspunde(res, 403, "semnatura invalida");
  }

  // 3. Ce facem, dupa tipul mesajului.
  //
  // Ne uitam la `mesaj.Type`, nu la headerul `x-amz-sns-message-type`. Headerul
  // NU intra in sirul semnat, deci oricine il poate scrie ce vrea; `Type` e
  // acoperit de semnatura pe care tocmai am verificat-o.
  const tip = mesaj.Type || "";

  if (tip === "SubscriptionConfirmation") {
    await confirmaAbonamentul(mesaj);
  } else if (tip === "Notification") {
    noteazaEmailul(mesaj);
  } else if (tip === "UnsubscribeConfirmation") {
    console.log("dezabonare confirmata de AWS");
  } else {
    console.log(`tip necunoscut de mesaj: ${tip}`);
  }

  return raspunde(res, 200, "ok");
}

// --- ce se face cu fiecare tip ---------------------------------------------

/** GET pe SubscribeURL. Fara el, abonamentul ramane "Pending" pe veci. */
async function confirmaAbonamentul(mesaj) {
  const url = mesaj.SubscribeURL || "";

  if (!urlDeLaAws(url)) {
    console.log(`RESPINS: SubscribeURL suspect: ${url}`);
    return;
  }

  const raspuns = await fetch(url);
  console.log(`abonament confirmat, status ${raspuns.status}`);
}

/**
 * Scoate cheia din S3 din notificare.
 *
 * `Message` e un SIR care contine JSON, nu un obiect - trebuie parsat inca o
 * data. E capcana clasica la SNS.
 */
function noteazaEmailul(mesaj) {
  let detalii;
  try {
    detalii = JSON.parse(mesaj.Message || "{}");
  } catch {
    console.log("Message nu e JSON valid");
    return;
  }

  const mail = detalii.mail || {};
  const actiune = (detalii.receipt || {}).action || {};

  console.log("EMAIL NOU");
  console.log(`  messageId SES : ${mail.messageId}`);
  console.log(`  de la         : ${mail.source}`);
  console.log(`  subiect       : ${(mail.commonHeaders || {}).subject}`);
  console.log(`  cheia in S3   : ${actiune.objectKey}`);
  console.log(`  bucket        : ${actiune.bucketName}`);
}

// --- verificarea semnaturii ------------------------------------------------

/**
 * URL-ul e https si gazda se termina in .amazonaws.com?
 *
 * Verificarea asta e obligatorie si usor de uitat. Fara ea, un atacator iti
 * trimite un mesaj cu `SigningCertURL` catre certificatul LUI, semnatura se
 * verifica perfect, si ai acceptat o notificare falsa.
 */
function urlDeLaAws(url) {
  let parti;
  try {
    parti = new URL(url);
  } catch {
    return false;
  }

  const gazda = parti.hostname.toLowerCase();
  return (
    parti.protocol === "https:" &&
    (gazda.endsWith(".amazonaws.com") || gazda.endsWith(".amazonaws.com.cn"))
  );
}

/** Sirul peste care AWS a calculat semnatura: `cheie\nvaloare\n`, in ordine. */
function sirCanonic(mesaj) {
  const campuri = CAMPURI_SEMNATE[mesaj.Type] || [];

  let rezultat = "";
  for (const camp of campuri) {
    if (camp in mesaj) {
      // `Subject` lipseste adesea - se sare, nu se pune gol
      rezultat += `${camp}\n${mesaj[camp]}\n`;
    }
  }
  return rezultat;
}

/** Descarca certificatul AWS si verifica semnatura mesajului. */
async function verificaSemnatura(mesaj) {
  const urlCertificat = mesaj.SigningCertURL || "";

  if (!urlDeLaAws(urlCertificat)) {
    return false;
  }

  try {
    const raspuns = await fetch(urlCertificat);
    const certificatPem = await raspuns.text();

    const certificat = new X509Certificate(certificatPem);
    const algoritm = mesaj.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1";

    const verificator = createVerify(algoritm);
    verificator.update(sirCanonic(mesaj), "utf8");
    verificator.end();

    return verificator.verify(certificat.publicKey, mesaj.Signature, "base64");
  } catch (eroare) {
    console.log(`verificarea semnaturii a esuat: ${eroare.message}`);
    return false;
  }
}

// --- ajutatoare ------------------------------------------------------------

/** Aduna corpul brut al cererii, cu bodyParser-ul lui Next oprit. */
function citesteCorpul(req) {
  return new Promise((rezolva, respinge) => {
    let text = "";

    req.setEncoding("utf8");

    req.on("data", (bucata) => {
      text += bucata;

      if (text.length > CORP_MAXIM) {
        respinge(new Error("corp prea mare"));
        req.destroy();
      }
    });

    req.on("end", () => rezolva(text));
    req.on("error", respinge);
  });
}

/** Raspuns scurt si imediat. SNS asteapta maximum 15 secunde. */
function raspunde(res, cod, text) {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  return res.status(cod).send(text);
}
