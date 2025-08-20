// Importa as ferramentas necessárias
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");

admin.initializeApp();
const db = admin.firestore();

// --- ATUALIZAÇÃO: TRAVA DE SEGURANÇA PARA A CHAVE DA API ---
let GEMINI_API_KEY;
try {
    GEMINI_API_KEY = functions.config().gemini.key;
    if (!GEMINI_API_KEY) {
        // Se a chave não for encontrada, este erro será claro nos logs.
        throw new Error("A chave da API do Gemini não foi encontrada na configuração do Firebase.");
    }
} catch (error) {
    console.error("ERRO CRÍTICO AO CARREGAR A CONFIGURAÇÃO: Não foi possível ler a chave da API do Gemini. Verifique se você executou o comando 'firebase functions:config:set gemini.key=SUA_CHAVE' corretamente.");
    throw error; // Impede a inicialização das funções se a chave estiver ausente.
}

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: "gemini-pro" });


// --- A FÁBRICA DE EXPERTS ---
exports.generateExpert = onDocumentCreated({
    document: 'users/{userId}/experts/{expertId}',
    region: 'southamerica-east1'
}, async (event) => {
    const snap = event.data;
    if (!snap) { return; }
    const expertRequest = snap.data();
    const rawAnswers = expertRequest.rawAnswers;

    console.log(`Iniciando geração REAL para o expert do usuário: ${event.params.userId}`);

    try {
        const claudiaMasterPrompt = `
            Você é a ClaudIA, uma arquiteta de IAs especialista em criar System Prompts para outros modelos de linguagem. 
            Sua tarefa é usar as respostas de uma entrevista para construir um System Prompt coeso, detalhado e eficaz em INGLÊS.
            Aqui estão as respostas do usuário:
            - Nome e Especialidade: ${rawAnswers.nameAndSpecialty}
            - Função Principal: ${rawAnswers.mainFunction}
            - Personalidade: ${rawAnswers.personality}
            - Tom de Voz: ${rawAnswers.toneOfVoice}
            - Regras e Restrições: ${rawAnswers.constraints}
            - Contexto Adicional: ${rawAnswers.context}
            Com base nessas respostas, gere um "System Prompt" completo e robusto. 
            O prompt deve ser escrito em INGLÊS, começar com "You are [Nome do Expert], [Especialidade]..." e incorporar todas as nuances da personalidade, tom e regras definidas.
            O output final deve ser APENAS o prompt, sem nenhuma outra palavra ou explicação sua.
        `;

        const result = await model.generateContent(claudiaMasterPrompt);
        const response = await result.response;
        const systemPrompt = response.text();
        const imageUrl = `https://placehold.co/256x256/EFEFEF/333333?text=${rawAnswers.nameAndSpecialty.split(' ')[0]}`;

        return snap.ref.update({
            name: rawAnswers.nameAndSpecialty.split(',')[0],
            specialty: rawAnswers.nameAndSpecialty.split(',')[1] || rawAnswers.mainFunction,
            systemPrompt: systemPrompt,
            imageUrl: imageUrl,
            status: 'completed',
            updatedAt: new Date()
        });

    } catch (error) {
        console.error("Erro na geração do expert:", error);
        return snap.ref.update({ status: 'failed', error: error.message });
    }
});


// --- A TELEFONISTA: GERADOR DE RESPOSTAS ---
exports.generateExpertResponse = onDocumentCreated({
    document: 'users/{userId}/experts/{expertId}/conversations/{conversationId}/messages/{messageId}',
    region: 'southamerica-east1'
}, async (event) => {
    const snap = event.data;
    if (!snap) { return; }
    const newMessage = snap.data();
    if (newMessage.sender !== 'user') { return; }

    const { userId, expertId, conversationId } = event.params;

    try {
        const expertRef = db.doc(`users/${userId}/experts/${expertId}`);
        const expertSnap = await expertRef.get();
        const expertData = expertSnap.data();

        if (!expertData || !expertData.systemPrompt) {
            throw new Error("Expert ou System Prompt não encontrado!");
        }

        const messagesRef = expertRef.collection('conversations').doc(conversationId).collection('messages');
        const messagesQuery = messagesRef.orderBy('createdAt', 'desc').limit(10);
        const messagesSnap = await messagesQuery.get();
        
        const history = messagesSnap.docs.map(doc => {
            const msg = doc.data();
            return {
                role: msg.sender === 'user' ? 'user' : 'model',
                parts: [{ text: msg.text }]
            };
        }).reverse();

        const chat = model.startChat({
            history: history,
            generationConfig: { maxOutputTokens: 1000 },
            systemInstruction: expertData.systemPrompt,
        });

        const result = await chat.sendMessage(newMessage.text);
        const response = await result.response;
        const expertReplyText = response.text();

        return messagesRef.add({
            text: expertReplyText,
            sender: 'expert',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

    } catch (error) {
        console.error("Erro ao gerar resposta do expert:", error);
        const messagesRef = db.collection('users').doc(userId).collection('experts').doc(expertId)
                            .collection('conversations').doc(conversationId).collection('messages');
        return messagesRef.add({
            text: "Desculpe, tive um problema para processar sua mensagem. Tente novamente.",
            sender: 'expert',
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
    }
});
