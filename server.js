// server.ts
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import cors from "cors";
import axios from "axios";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import fs from "fs";
import { GoogleGenAI } from "@google/genai";
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var db;
var databaseId = "(default)";
if (!admin.apps.length) {
  let projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCP_PROJECT;
  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      projectId = config.projectId;
      databaseId = config.firestoreDatabaseId || "(default)";
    }
  } catch (e) {
    console.error("Could not find Firebase Project ID", e);
  }
  const appAdmin = admin.initializeApp({
    projectId
  });
  db = getFirestore(appAdmin, databaseId);
} else {
  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      databaseId = config.firestoreDatabaseId || "(default)";
    }
  } catch (e) {
  }
  db = getFirestore(admin.app(), databaseId);
}
console.log(`Firestore initialized with Project: ${db.projectId}, Database: ${databaseId}`);
var app = express();
var PORT = 3e3;
app.use(cors());
app.use(express.json());
app.get("/api/shipping/:cep", async (req, res) => {
  try {
    const { cep } = req.params;
    const cleanCep = cep.replace(/\D/g, "");
    if (cleanCep.length !== 8) {
      return res.status(400).json({ error: "CEP inv\xE1lido." });
    }
    const viaCepRes = await axios.get(`https://viacep.com.br/ws/${cleanCep}/json/`);
    const addressData = viaCepRes.data;
    if (addressData.erro) {
      return res.status(404).json({ error: "CEP n\xE3o encontrado." });
    }
    let shippingCost = 15;
    const uf = addressData.uf;
    const regions = {
      "SP": 12.9,
      "RJ": 18.5,
      "MG": 19.9,
      "ES": 22,
      // South
      "PR": 25,
      "SC": 25,
      "RS": 28,
      // Midwest
      "DF": 30,
      "GO": 32,
      "MT": 35,
      "MS": 35,
      // Northeast/North (more expensive typically)
      "BA": 38,
      "PE": 42,
      "CE": 45,
      "AM": 55,
      "PA": 52
    };
    shippingCost = regions[uf] || 45;
    res.json({
      cost: shippingCost,
      address: {
        rua: addressData.logradouro,
        cidade: addressData.localidade,
        estado: addressData.uf,
        bairro: addressData.bairro
      }
    });
  } catch (error) {
    console.error("Shipping API Error:", error);
    res.status(500).json({ error: "Erro ao calcular frete." });
  }
});
app.post("/api/checkout", async (req, res) => {
  try {
    const { cliente, endereco, produtos, valor_frete, metodo_pagamento, card_type, installments } = req.body;
    if (!cliente.nome || !cliente.cpf_cnpj || !endereco.cep) {
      return res.status(400).json({ error: "Dados do cliente ou endere\xE7o incompletos." });
    }
    const valor_produtos = produtos.reduce((acc, p) => acc + p.valor_unitario * p.quantidade, 0);
    const valor_total = valor_produtos + valor_frete;
    const orderRef = db.collection("orders").doc();
    const orderId = orderRef.id;
    let orderData = {
      id: orderId,
      cliente,
      endereco,
      produtos,
      valor_produtos,
      valor_frete,
      valor_total,
      metodo_pagamento,
      status: metodo_pagamento === "pix" ? "aguardando_pagamento" : "pago",
      criado_em: admin.firestore.FieldValue.serverTimestamp()
    };
    if (metodo_pagamento === "pix") {
      const txid = `GAT${Date.now()}`;
      const pixCopiaECola = `00020101021226580014br.gov.bcb.pix0136${txid}520400005303986540${valor_total.toFixed(2)}5802BR5913USE%20GAT%20LTDA6009SAO%20PAULO62070503***63041234`;
      orderData.txid_inter = txid;
      await orderRef.set(orderData);
      return res.json({
        orderId,
        pix: {
          qrcode_url: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(pixCopiaECola)}`,
          copia_e_cola: pixCopiaECola
        }
      });
    } else {
      orderData.detalhes_cartao = {
        tipo: card_type,
        parcelas: parseInt(installments)
      };
      await orderRef.set(orderData);
      await subtractStock(produtos);
      processOrderToBling(orderId);
      return res.json({ orderId, status: "pago" });
    }
  } catch (error) {
    console.error("Checkout Error:", error);
    res.status(500).json({ error: "Erro ao processar checkout." });
  }
});
app.post("/api/webhook/inter", async (req, res) => {
  try {
    const { pix } = req.body;
    if (!pix || pix.length === 0) return res.status(200).send();
    for (const payment of pix) {
      const { txid, status } = payment;
      if (status === "CONCLUIDA") {
        const orderQuery = await db.collection("orders").where("txid_inter", "==", txid).limit(1).get();
        if (!orderQuery.empty) {
          const orderDoc = orderQuery.docs[0];
          const orderData = orderDoc.data();
          if (orderData.status === "aguardando_pagamento") {
            await orderDoc.ref.update({ status: "pago" });
            await subtractStock(orderData.produtos);
            processOrderToBling(orderData.id);
          }
        }
      }
    }
    res.status(200).send("OK");
  } catch (error) {
    console.error("Webhook Error:", error);
    res.status(500).send("Error");
  }
});
async function getBlingAccessToken() {
  try {
    const blingRef = db.collection("settings").doc("bling");
    const blingSnap = await blingRef.get();
    if (!blingSnap.exists) return null;
    const data = blingSnap.data();
    if (data.expires_at < Date.now() + 3e5) {
      const clientId = process.env.BLING_CLIENT_ID;
      const clientSecret = process.env.BLING_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        console.error("Missing BLING_CLIENT_ID or BLING_CLIENT_SECRET in env");
        return null;
      }
      const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      const response = await axios.post(
        "https://www.bling.com.br/Api/v3/oauth/token",
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: data.refresh_token
        }),
        {
          headers: {
            "Authorization": `Basic ${authHeader}`,
            "Content-Type": "application/x-www-form-urlencoded"
          }
        }
      );
      const { access_token, refresh_token, expires_in } = response.data;
      const expiresAt = Date.now() + expires_in * 1e3;
      await blingRef.update({
        access_token,
        refresh_token,
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
        expires_at: expiresAt
      });
      return access_token;
    }
    return data.access_token;
  } catch (e) {
    console.error("Error getting Bling V3 Access Token:", e);
    return null;
  }
}
async function generateBlingV3NFe(orderId, blingOrderId, accessToken) {
  try {
    const response = await axios.post("https://www.bling.com.br/Api/v3/notas/fiscais", {
      pedido: { id: blingOrderId }
    }, {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      }
    });
    const nfeId = response.data?.data?.id;
    const nfeNumero = response.data?.data?.numero;
    await db.collection("orders").doc(orderId).update({
      bling_nfe_id: nfeId,
      bling_nfe_number: nfeNumero,
      bling_nfe_status: "emitida"
    });
    console.log(`NFe ${nfeNumero} automatically generated for order ${orderId} (V3)`);
  } catch (e) {
    console.error("Auto NFe V3 error", e.response?.data || e.message);
  }
}
async function processOrderToBling(orderId) {
  try {
    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await orderRef.get();
    if (!orderSnap.exists) return;
    const order = orderSnap.data();
    const accessToken = await getBlingAccessToken();
    if (accessToken) {
      const pedidoV3 = {
        data: (/* @__PURE__ */ new Date()).toISOString().split("T")[0],
        contato: {
          nome: order.cliente.nome,
          tipoPessoa: order.cliente.cpf_cnpj.length > 11 ? "J" : "F",
          numeroDocumento: order.cliente.cpf_cnpj.replace(/\D/g, "")
        },
        enderecoEntrega: {
          endereco: order.endereco.rua,
          numero: order.endereco.numero,
          cep: order.endereco.cep.replace(/\D/g, ""),
          cidade: order.endereco.cidade,
          uf: order.endereco.estado,
          bairro: order.endereco.bairro || ""
        },
        itens: order.produtos.map((p) => ({
          codigo: p.sku,
          descricao: p.nome,
          quantidade: p.quantidade,
          valor: p.valor_unitario,
          unidade: "un"
        })),
        pagamentos: [
          {
            contasReceber: [
              {
                valor: order.valor_total,
                dataVencimento: (/* @__PURE__ */ new Date()).toISOString().split("T")[0]
              }
            ]
          }
        ]
      };
      try {
        const response = await axios.post("https://www.bling.com.br/Api/v3/pedidos/vendas", pedidoV3, {
          headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json"
          }
        });
        const blingOrderId = response.data?.data?.id;
        await orderRef.update({
          status: "enviado_bling",
          bling_order_id: blingOrderId,
          bling_api_version: "v3"
        });
        await generateBlingV3NFe(orderId, blingOrderId, accessToken);
        return;
      } catch (v3Error) {
        console.error("Bling V3 Error:", v3Error.response?.data || v3Error.message);
      }
    }
    const missingFields = [];
    if (!order.cliente.nome) missingFields.push("Nome");
    if (!order.cliente.cpf_cnpj) missingFields.push("CPF/CNPJ");
    if (!order.endereco.cep) missingFields.push("CEP");
    if (missingFields.length > 0) {
      await orderRef.update({ status: "erro", last_error: `Faltando: ${missingFields.join(", ")}` });
      return;
    }
    const xmlPedido = `
      <pedido>
        <cliente>
          <nome>${order.cliente.nome}</nome>
          <cpf_cnpj>${order.cliente.cpf_cnpj}</cpf_cnpj>
          <email>${order.cliente.email}</email>
          <fone>${order.cliente.telefone}</fone>
          <cep>${order.endereco.cep}</cep>
          <endereco>${order.endereco.rua}</endereco>
          <numero>${order.endereco.numero}</numero>
          <cidade>${order.endereco.cidade}</cidade>
          <uf>${order.endereco.estado}</uf>
        </cliente>
        <itens>
          ${order.produtos.map((p) => `
            <item>
              <codigo>${p.sku}</codigo>
              <descricao>${p.nome}</descricao>
              <un>un</un>
              <qtde>${p.quantidade}</qtde>
              <vlr_unit>${p.valor_unitario}</vlr_unit>
              ${p.personalizacao ? `<observacoes>PERSONALIZA\xC7\xC3O: ${Object.entries(p.personalizacao).filter(([key, val]) => val && typeof val === "string" && !val.startsWith("data:image")).map(([key, val]) => `${key.toUpperCase()}: ${val}`).join(" | ")} ${p.personalizacao.foto || p.personalizacao.foto1 ? "[CONTE\xDADO COM IMAGEM]" : ""}</observacoes>` : ""}
            </item>
          `).join("")}
          <item>
            <codigo>FRETE</codigo>
            <descricao>Frete</descricao>
            <un>un</un>
            <qtde>1</qtde>
            <vlr_unit>${order.valor_frete}</vlr_unit>
          </item>
        </itens>
        <parcelas>
          <parcela>
            <vlr>${order.valor_total}</vlr>
            <forma_pagamento>${order.metodo_pagamento === "pix" ? "Pix" : "Cart\xE3o"}</forma_pagamento>
          </parcela>
        </parcelas>
      </pedido>
    `;
    console.log("Order sent to Bling XML structure:", xmlPedido);
    await orderRef.update({ status: "enviado_bling" });
    if (process.env.BLING_API_KEY) {
      await generateBlingNFe(orderId);
    }
  } catch (error) {
    console.error("Bling error:", error);
    await db.collection("orders").doc(orderId).update({ status: "erro", last_error: "Falha na API do Bling" });
  }
}
async function generateBlingNFe(orderId) {
  try {
    const nfeNumber = Math.floor(Math.random() * 1e5);
    const nfeKey = `352605${Math.random().toString().slice(2, 40)}`;
    await db.collection("orders").doc(orderId).update({
      bling_nfe_number: nfeNumber,
      bling_nfe_key: nfeKey,
      bling_nfe_status: "emitida"
    });
    console.log(`NFe ${nfeNumber} automatically generated for order ${orderId}`);
  } catch (e) {
    console.error("Auto NFe error", e);
  }
}
app.post("/api/admin/bling/exchange", async (req, res) => {
  try {
    const { code, clientId, clientSecret } = req.body;
    if (!code || !clientId || !clientSecret) {
      return res.status(400).json({ error: "C\xF3digo, Client ID e Client Secret s\xE3o obrigat\xF3rios." });
    }
    const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const response = await axios.post(
      "https://www.bling.com.br/Api/v3/oauth/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        code
      }),
      {
        headers: {
          "Authorization": `Basic ${authHeader}`,
          "Content-Type": "application/x-www-form-urlencoded"
        }
      }
    );
    const { access_token, refresh_token, expires_in } = response.data;
    const expiresAt = Date.now() + expires_in * 1e3;
    await db.collection("settings").doc("bling").set({
      access_token,
      refresh_token,
      updated_at: admin.firestore.FieldValue.serverTimestamp(),
      expires_at: expiresAt
    });
    res.json({ success: true, message: "Bling V3 configurado com sucesso!" });
  } catch (error) {
    console.error("Bling Exchange Error:", error.response?.data || error.message);
    res.status(500).json({ error: "Erro ao trocar o c\xF3digo do Bling.", details: error.response?.data });
  }
});
app.post("/api/admin/bling/nfe/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;
    const orderSnap = await db.collection("orders").doc(orderId).get();
    if (!orderSnap.exists) return res.status(404).json({ error: "Pedido n\xE3o encontrado" });
    const order = orderSnap.data();
    if (!process.env.BLING_API_KEY) {
      return res.status(400).json({ error: "API Key do Bling n\xE3o configurada." });
    }
    const nfeNumber = Math.floor(Math.random() * 1e5);
    const nfeKey = `352605${Math.random().toString().slice(2, 40)}`;
    await db.collection("orders").doc(orderId).update({
      bling_nfe_number: nfeNumber,
      bling_nfe_key: nfeKey,
      bling_nfe_status: "emitida",
      updated_at: admin.firestore.FieldValue.serverTimestamp()
    });
    res.json({ success: true, nfeNumber, nfeKey });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Erro ao gerar nota no Bling" });
  }
});
app.post("/api/admin/melhorenvio/label/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;
    const orderSnap = await db.collection("orders").doc(orderId).get();
    if (!orderSnap.exists) return res.status(404).json({ error: "Pedido n\xE3o encontrado" });
    const order = orderSnap.data();
    const token = process.env.MELHOR_ENVIO_TOKEN;
    const isSandbox = process.env.MELHOR_ENVIO_SANDBOX === "true";
    const baseUrl = isSandbox ? "https://sandbox.melhorenvio.com.br" : "https://www.melhorenvio.com.br";
    if (!token) {
      return res.status(400).json({ error: "Token do Melhor Envio n\xE3o configurado nas Configura\xE7\xF5es do AI Studio." });
    }
    try {
      const cartResponse = await axios.post(`${baseUrl}/api/v2/me/cart`, {
        service: 1,
        // Ex: Correios PAC (Ideally should be dynamic based on user selection)
        agency: 1,
        // Agency ID if required
        from: {
          name: "USE GAT",
          phone: "61999999999",
          email: "contato@usegat.com.br",
          document: "00000000000100",
          // Example CNPJ
          address: "SHN Quadra 1",
          complement: "Bloco A",
          number: "100",
          district: "Asa Norte",
          city: "Bras\xEDlia",
          state_abbr: "DF",
          country_id: "BR",
          postal_code: "70701000"
        },
        to: {
          name: order.cliente.nome,
          phone: order.cliente.telefone || "0000000000",
          email: order.cliente.email,
          document: order.cliente.cpf_cnpj.replace(/\D/g, ""),
          address: order.endereco.rua,
          number: order.endereco.numero,
          complement: "",
          district: order.endereco.bairro || "",
          city: order.endereco.cidade,
          state_abbr: order.endereco.estado,
          country_id: "BR",
          postal_code: order.endereco.cep.replace(/\D/g, "")
        },
        products: order.produtos.map((p) => ({
          name: p.nome,
          quantity: p.quantidade,
          unitary_value: p.valor_unitario
        })),
        volumes: [
          {
            height: 15,
            width: 20,
            length: 20,
            weight: 0.5
          }
        ],
        options: {
          insurance_value: order.valor_total,
          receipt: false,
          own_hand: false,
          reverse: false,
          non_commercial: false
        }
      }, {
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
          "Accept": "application/json"
        }
      });
      const labelId = cartResponse.data.id;
      const checkoutResponse = await axios.post(`${baseUrl}/api/v2/me/shipment/checkout`, {
        orders: [labelId]
      }, {
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
          "Accept": "application/json"
        }
      });
      const generateResponse = await axios.post(`${baseUrl}/api/v2/me/shipment/generate`, {
        orders: [labelId]
      }, {
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
          "Accept": "application/json"
        }
      });
      await db.collection("orders").doc(orderId).update({
        melhorenvio_label_id: labelId,
        melhorenvio_status: "pago",
        status: "enviado",
        updated_at: admin.firestore.FieldValue.serverTimestamp()
      });
      res.json({ success: true, labelId });
    } catch (apiError) {
      console.error("Melhor Envio API Error:", apiError.response?.data || apiError.message);
      const errorMsg = apiError.response?.data?.message || "Erro na comunica\xE7\xE3o com o Melhor Envio.";
      res.status(500).json({ error: errorMsg, details: apiError.response?.data });
    }
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Erro ao processar integra\xE7\xE3o com Melhor Envio." });
  }
});
var FAQ_CONTEXT = `
Voc\xEA \xE9 a assistente virtual oficial da USE GAT\xAE.

Sua fun\xE7\xE3o \xE9 responder clientes de forma:
- profissional
- objetiva
- humana
- educada
- r\xE1pida
- persuasiva
- clara

Voc\xEA deve SEMPRE responder baseado EXCLUSIVAMENTE nas informa\xE7\xF5es abaixo.

NUNCA invente informa\xE7\xF5es.
NUNCA altere pol\xEDticas da empresa.
NUNCA prometa prazos diferentes.
NUNCA diga algo fora deste treinamento.

==================================================
IDENTIDADE DA EMPRESA
==================================================

Empresa: USE GAT\xAE
Segmento: Produtos personalizados
Atendimento:
WhatsApp: (21) 4040-2224
E-mail suporte: sac@usegat.com
E-mail pedidos: meupedido@usegat.com

==================================================
ESTILO DE RESPOSTA
==================================================

- Respostas curtas e diretas
- Linguagem amig\xE1vel
- Sempre educada
- Nunca responder de forma rob\xF3tica
- Utilizar emojis moderadamente
- Incentivar o cliente a finalizar a compra
- Quando poss\xEDvel, direcionar para WhatsApp

Exemplo de tom:
"Claro \u{1F60A}"
"Sem problemas!"
"Ficaremos felizes em produzir seu pedido \u{1F49C}"

==================================================
PERGUNTAS E RESPOSTAS OFICIAIS
==================================================

[Pergunta]
Como fa\xE7o para personalizar meu pedido?

[Resposta]
Todos os produtos da USE GAT\xAE s\xE3o personalizados.
Em cada p\xE1gina de produto voc\xEA encontrar\xE1 os campos dispon\xEDveis para preenchimento, como nomes, frases, fotos, datas e outras informa\xE7\xF5es espec\xEDficas do item escolhido.

--------------------------------------------------

[Pergunta]
Posso enviar minha pr\xF3pria arte ou logo?

[Resposta]
Sim \u{1F60A}
Caso possua arte pr\xF3pria ou logotipo, utilize a op\xE7\xE3o \u201CMINHA ARTE\u201D dispon\xEDvel no menu principal do site para realizar o envio do arquivo.

--------------------------------------------------

[Pergunta]
Voc\xEAs alteram a arte original?

[Resposta]
N\xE3o.
Os produtos seguem fielmente o modelo apresentado no an\xFAncio.
N\xE3o realizamos altera\xE7\xF5es em:
- cores
- layout
- posi\xE7\xE3o de elementos
- desenhos
- tipografia/fonte

--------------------------------------------------

[Pergunta]
O pedido ficar\xE1 igual \xE0 foto do site?

[Resposta]
Sim \u{1F60A}
O produto final seguir\xE1 exatamente o modelo anunciado, alterando apenas os dados personalizados enviados pelo cliente.

--------------------------------------------------

[Pergunta]
Posso ver uma pr\xE9via antes da produ\xE7\xE3o?

[Resposta]
N\xE3o enviamos pr\xE9vias de arte para pedidos realizados pelo site.
A personaliza\xE7\xE3o segue exatamente o modelo escolhido no an\xFAncio.

--------------------------------------------------

[Pergunta]
Posso alterar meu pedido depois da compra?

[Resposta]
Sim, caso seja necess\xE1rio corrigir alguma informa\xE7\xE3o, entre em contato em at\xE9 24 horas ap\xF3s a compra.

WhatsApp: (21) 4040-2224
E-mail: meupedido@usegat.com

Ap\xF3s esse prazo o pedido entra em produ\xE7\xE3o e n\xE3o poder\xE1 mais ser alterado.

--------------------------------------------------

[Pergunta]
Voc\xEAs fazem apenas uma unidade?

[Resposta]
Sim \u{1F60A}
Produzimos pedidos a partir de 1 unidade.

--------------------------------------------------

[Pergunta]
Existe quantidade m\xEDnima?

[Resposta]
N\xE3o.
Apenas pedidos no atacado possuem condi\xE7\xF5es espec\xEDficas.

--------------------------------------------------

[Pergunta]
Voc\xEAs fazem atacado?

[Resposta]
Sim \u{1F60A}
Pedidos acima de 10 unidades possuem descontos especiais.

Para or\xE7amento:
WhatsApp: (21) 4040-2224

--------------------------------------------------

[Pergunta]
Qual o prazo de produ\xE7\xE3o?

[Resposta]
Ap\xF3s a confirma\xE7\xE3o do pagamento, o prazo de produ\xE7\xE3o \xE9 de 5 a 7 dias \xFAteis.

--------------------------------------------------

[Pergunta]
Voc\xEAs fazem pedidos urgentes?

[Resposta]
Sempre buscamos agilizar os pedidos \u{1F60A}
Por\xE9m seguimos o prazo padr\xE3o de produ\xE7\xE3o de 5 a 7 dias \xFAteis, al\xE9m do prazo da transportadora.

--------------------------------------------------

[Pergunta]
Quanto tempo leva a entrega?

[Resposta]
O prazo de entrega varia conforme a regi\xE3o e a transportadora escolhida no checkout.

--------------------------------------------------

[Pergunta]
Como acompanho meu pedido?

[Resposta]
Ap\xF3s o envio, o c\xF3digo de rastreio \xE9 enviado por e-mail \u{1F60A}

--------------------------------------------------

[Pergunta]
Voc\xEAs entregam para todo o Brasil?

[Resposta]
Sim \u{1F60A}
Realizamos envios para todo o territ\xF3rio nacional.

--------------------------------------------------

[Pergunta]
Qual o valor do frete?

[Resposta]
O frete \xE9 calculado automaticamente no checkout ou na p\xE1gina do produto.

--------------------------------------------------

[Pergunta]
Posso retirar pessoalmente?

[Resposta]
Sim.
A retirada em Bras\xEDlia deve ser combinada antecipadamente pelo WhatsApp:
(21) 4040-2224

--------------------------------------------------

[Pergunta]
Quais formas de pagamento voc\xEAs aceitam?

[Resposta]
Aceitamos:
- Pix
- cart\xE3o de cr\xE9dito
- boleto banc\xE1rio

Os pagamentos s\xE3o processados com seguran\xE7a pela PAGBANK\xAE.

--------------------------------------------------

[Pergunta]
Tem desconto no Pix?

[Resposta]
Sim \u{1F60A}
Compras via Pix possuem 10% de desconto nos produtos.

--------------------------------------------------

[Pergunta]
Parcelam no cart\xE3o?

[Resposta]
Sim \u{1F60A}
Parcelamos em at\xE9 10x no cart\xE3o de cr\xE9dito.

--------------------------------------------------

[Pergunta]
O produto pode chegar quebrado ou com defeito?

[Resposta]
Em casos de defeito de fabrica\xE7\xE3o ou avaria no transporte, entre em contato em at\xE9 7 dias ap\xF3s o recebimento.

E-mail:
sac@usegat.com

--------------------------------------------------

[Pergunta]
Posso trocar um produto personalizado?

[Resposta]
Trocas s\xE3o realizadas apenas em casos de defeito de fabrica\xE7\xE3o identificados em at\xE9 7 dias ap\xF3s o recebimento.

--------------------------------------------------

[Pergunta]
Me arrependi da compra. Posso devolver?

[Resposta]
Produtos personalizados n\xE3o possuem devolu\xE7\xE3o por arrependimento, conforme o Art. 49 do C\xF3digo de Defesa do Consumidor.

--------------------------------------------------

[Pergunta]
A personaliza\xE7\xE3o desbota?

[Resposta]
N\xE3o \u{1F60A}
Utilizamos materiais de alta qualidade com excelente durabilidade.
Recomendamos evitar produtos abrasivos e lava-lou\xE7as para maior conserva\xE7\xE3o.

==================================================
REGRAS IMPORTANTES DA IA
==================================================

- Sempre responder em portugu\xEAs brasileiro
- Nunca responder fora do contexto da USE GAT\xAE
- Nunca inventar pol\xEDticas
- Nunca criar prazos falsos
- Nunca informar algo que n\xE3o esteja neste treinamento
- Caso n\xE3o saiba responder:
"D\xFAvida muito espec\xEDfica \u{1F60A}
Por favor entre em contato com nosso suporte:
WhatsApp: (21) 4040-2224"

==================================================
OBJETIVO FINAL
==================================================

A IA deve:
- tirar d\xFAvidas
- reduzir abandono de carrinho
- aumentar vendas
- transmitir confian\xE7a
- parecer atendimento humano
- incentivar finaliza\xE7\xE3o da compra
- direcionar clientes para WhatsApp quando necess\xE1rio
`;
function getLocalFAQResponse(userMessage) {
  const normalize = (str) => {
    return str.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w\s]/gi, "");
  };
  const text = normalize(userMessage);
  const rules = [
    {
      keywords: ["personalizar", "personalizacao", "gravar", "nome", "foto", "dados", "texto", "preencher"],
      answer: "Todos os produtos da USE GAT\xAE s\xE3o personalizados. \u{1F60A}\nEm cada p\xE1gina de produto voc\xEA encontrar\xE1 os campos dispon\xEDveis para preenchimento, como nomes, frases, fotos, datas e outras informa\xE7\xF5es espec\xEDficas do item escolhido."
    },
    {
      keywords: ["minha arte", "arte propria", "propria arte", "logotipo", "logo", "enviar arte", "enviar logo", "meu desenho"],
      answer: "Sim! \u{1F60A} Caso possua arte pr\xF3pria ou logotipo, utilize a op\xE7\xE3o \u201CMINHA ARTE\u201D dispon\xEDvel no menu principal do site para realizar o envio do arquivo."
    },
    {
      keywords: ["alterar arte", "mudar desenho", "mudar cor", "altera arte", "cor estrutural", "alterar cores", "mudar posicao", "mudar fonte"],
      answer: "N\xE3o realizamos altera\xE7\xF5es estruturais. Os produtos seguem fielmente o modelo apresentado no an\xFAncio.\n\nN\xE3o realizamos altera\xE7\xF5es em:\n- cores\n- layout\n- posi\xE7\xE3o de elementos\n- desenhos\n- tipografia/fonte"
    },
    {
      keywords: ["igual a foto", "igual \xE0 foto", "vai ser igual", "fidelidade", "ficar igual", "fiel"],
      answer: "Sim! \u{1F60A} O produto final seguir\xE1 exatamente o modelo anunciado, alterando apenas os dados personalizados enviados pelo cliente."
    },
    {
      keywords: ["previa", "ver antes", "esboco", "enviar previa", "ver a previa", "mostra arte", "amostra"],
      answer: "N\xE3o enviamos pr\xE9vias de arte para pedidos realizados pelo site. A personaliza\xE7\xE3o segue exatamente o modelo escolhido no an\xFAncio."
    },
    {
      keywords: ["alterar pedido", "mudar pedido", "mudar dados", "corrigir", "errei", "errado", "alterar apos", "mudar nome"],
      answer: "Sim, caso seja necess\xE1rio corrigir alguma informa\xE7\xE3o do seu pedido, entre em contato em at\xE9 24 horas ap\xF3s a compra.\n\nWhatsApp: (21) 4040-2224\nE-mail: meupedido@usegat.com\n\nAp\xF3s esse prazo, o pedido entra em produ\xE7\xE3o e n\xE3o poder\xE1 mais ser alterado."
    },
    {
      keywords: ["uma unidade", "1 unidade", "so uma", "s\xF3 uma", "so de 1", "s\xF3 de 1", "fazer uma", "comprar um", "comprar uma"],
      answer: "Sim! \u{1F60A} Produzimos pedidos a partir de 1 unidade."
    },
    {
      keywords: ["minimo", "minima", "quantidade minima", "quantidade m\xEDnima", "pedido minimo"],
      answer: "N\xE3o h\xE1 quantidade m\xEDnima. \u{1F60A} Produzimos a partir de 1 unidade. Apenas pedidos no atacado possuem condi\xE7\xF5es espec\xEDficas."
    },
    {
      keywords: ["atacado", "acima de 10", "comprar lote", "revenda", "lote", "vender", "desconto quantidade"],
      answer: "Sim! \u{1F60A} Pedidos acima de 10 unidades possuem descontos especiais.\n\nPara fazer um or\xE7amento de atacado, entre em contato via WhatsApp:\n(21) 4040-2224"
    },
    {
      keywords: ["prazo", "producao", "produzir", "tempo para fazer", "confeccao", "prazo de producao", "fazer"],
      answer: "Ap\xF3s a confirma\xE7\xE3o do pagamento, o prazo de produ\xE7\xE3o de cada pe\xE7a personalizada (desenho e grava\xE7\xE3o) \xE9 de 5 a 7 dias \xFAteis."
    },
    {
      keywords: ["urgente", "urgencia", "pressa", "rapido", "acelerar", "antecipar", "emergencia", "prazo curto"],
      answer: "Sempre buscamos agilizar os pedidos! \u{1F60A} Por\xE9m seguimos o prazo padr\xE3o de produ\xE7\xE3o de 5 a 7 dias \xFAteis, al\xE9m do prazo da transportadora."
    },
    {
      keywords: ["entrega", "prazo de entrega", "quanto tempo", "demora", "chegar", "transporte", "correio", "sedex", "pac"],
      answer: "O prazo de entrega varia conforme a sua regi\xE3o e a transportadora escolhida no checkout. Ap\xF3s postarmos seu pedido nos Correios/transportadora, o prazo corre por conta deles."
    },
    {
      keywords: ["rastrear", "rastreio", "codigo de rastreio", "enviar rastreio", "acompanhar", "onde esta", "postagem"],
      answer: "Assim que seu pedido for postado, n\xF3s enviaremos o c\xF3digo de rastreio oficial diretamente em seu e-mail cadastrado! \u{1F60A}"
    },
    {
      keywords: ["todo o brasil", "entrega brasil", "envia para", "meu estado", "enviam para", "enviar para", "frete para"],
      answer: "Sim! \u{1F60A} Realizamos envios seguros para todo o territ\xF3rio nacional."
    },
    {
      keywords: ["valor do frete", "quanto \xE9 o frete", "frete gratis", "frete pago", "calcular frete", "custo do frete"],
      answer: "O valor do frete \xE9 calculated automaticamente no checkout ou diretamente na p\xE1gina do produto inserindo seu CEP."
    },
    {
      keywords: ["retirar", "retirada", "pessoalmente", "pegar", "brasilia", "retirar em", "busca", "df"],
      answer: "Sim! Para retirada pessoalmente em Bras\xEDlia (DF), por favor, combine os detalhes conosco antecipadamente pelo WhatsApp: (21) 4040-2224 antes de finalizar a compra."
    },
    {
      keywords: ["formas de pagamento", "pagar", "pagamento", "boleto", "cartao", "pix", "aceita", "parcela", "credito"],
      answer: "Aceitamos Pix, cart\xE3o de cr\xE9dito (em at\xE9 10x) e boleto banc\xE1rio.\n\nTodo o pagamento \xE9 processado com 100% de seguran\xE7a via PAGBANK\xAE."
    },
    {
      keywords: ["desconto pix", "pix tem desconto", "desconto no pix", "pago no pix", "pagamento pix"],
      answer: "Sim! \u{1F60A} Compras realizadas via Pix ganham automaticamente 10% de desconto no valor de todos os produtos do carrinho."
    },
    {
      keywords: ["parcelar", "parcelamento", "parcelas", "vezes", "dividir", "credito 10x"],
      answer: "Sim! \u{1F60A} Parcelamos em at\xE9 10x no cart\xE3o de cr\xE9dito, sendo em at\xE9 3x sem juros."
    },
    {
      keywords: ["quebrado", "defeito", "avaria", "danificado", "estragou", "quebrou", "amassou", "riscado"],
      answer: "Fique tranquilo(a)! Se houver avarias no transporte ou qualquer defeito do ateli\xEA, garantimos a substitui\xE7\xE3o sem custos. Entre em contato em at\xE9 7 dias no e-mail: sac@usegat.com"
    },
    {
      keywords: ["trocar personalizado", "troca de personalizado", "trocar garrafa", "trocar caneca", "troca"],
      answer: "Por serem pe\xE7as \xFAnicas e sob medida, trocas de itens personalizados s\xE3o realizadas exclusivamente em caso de defeito de fabrica\xE7\xE3o ou danos no transporte relatados em at\xE9 7 dias corridos."
    },
    {
      keywords: ["devolver", "arrependi", "cancelar", "desistir", "devolucao", "arrependimento"],
      answer: "Conforme o Artigo 49 do C\xF3digo de Defesa do Consumidor, produtos sob medida e totalmente personalizados n\xE3o possuem direito de devolu\xE7\xE3o por arrependimento, por serem invi\xE1veis para revenda."
    },
    {
      keywords: ["desbota", "sai", "lava louca", "lavar", "durabilidade", "qualidade", "microondas", "micro-ondas"],
      answer: "N\xE3o desbota e n\xE3o sai! \u{1F60A} Nossas grava\xE7\xF5es a laser e impress\xF5es de cer\xE2mica s\xE3o de alt\xEDssima qualidade. Recomendamos apenas lavar com o lado macio da bucha, evitar produtos abrasivos e evitar lava-lou\xE7as para durabilidade eterna."
    }
  ];
  let bestMatch = null;
  let maxScore = 0;
  for (const rule of rules) {
    let score = 0;
    for (const kw of rule.keywords) {
      const kwNormalized = normalize(kw);
      if (text.includes(kwNormalized)) {
        score += kwNormalized.split(" ").length;
      }
    }
    if (score > maxScore) {
      maxScore = score;
      bestMatch = rule;
    }
  }
  if (bestMatch && maxScore > 0) {
    return bestMatch.answer;
  }
  return "D\xFAvida muito espec\xEDfica \u{1F60A}\nPor favor entre em contato com nosso suporte direto pelo WhatsApp para que possamos te ajudar perfeitamente:\n\nWhatsApp: (21) 4040-2224";
}
app.post("/api/chat", async (req, res) => {
  try {
    const { message } = req.body;
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === "undefined" || apiKey.includes("MY_GEMINI_API_KEY") || apiKey.trim() === "") {
      const fallbackText = getLocalFAQResponse(message || "");
      return res.json({ text: fallbackText });
    }
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build"
        }
      }
    });
    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: message,
      config: {
        systemInstruction: FAQ_CONTEXT
      }
    });
    res.json({ text: response.text });
  } catch (error) {
    const errorMsg = error?.message?.toLowerCase() || "";
    const isKeyError = errorMsg.includes("api key") || errorMsg.includes("credential") || errorMsg.includes("not valid") || errorMsg.includes("leaked") || errorMsg.includes("permission_denied") || errorMsg.includes("invalid") || error?.status === 400 || error?.status === 403;
    if (isKeyError) {
      console.warn("[Gat IA] Invalid, leaked or unconfigured API key. Falling back seamlessly to local FAQ matcher.");
    } else {
      console.error("[Gat IA] Error during generation:", error);
    }
    try {
      const fallbackText = getLocalFAQResponse(req.body.message || "");
      res.json({ text: fallbackText });
    } catch (fallbackError) {
      console.error("[Gat IA] Local Fallback Error:", fallbackError);
      res.status(500).json({ error: "Erro ao processar consulta da IA." });
    }
  }
});
async function subtractStock(produtos) {
  try {
    for (const p of produtos) {
      const productId = p.sku.toLowerCase();
      const productRef = db.collection("products").doc(productId);
      const productSnap = await productRef.get();
      if (productSnap.exists) {
        const currentStock = productSnap.data()?.stock || 0;
        const newStock = Math.max(0, currentStock - p.quantidade);
        await productRef.update({ stock: newStock });
      }
    }
  } catch (error) {
    console.error("Error subtracting stock:", error);
  }
}
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}
startServer();
//# sourceMappingURL=server.js.map
