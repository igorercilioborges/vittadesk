import { Router, json, type Request, type Response } from 'express';
import { z } from 'zod';
import { config, db, result, safeLog } from './config.js';

export class ClinicError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

export const clinicHttp = Router();
clinicHttp.use((req, res, next) => {
  if (req.get('Origin') === new URL(config.WEB_ORIGIN).origin) {
    res.set('Access-Control-Allow-Origin', new URL(config.WEB_ORIGIN).origin);
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.vary('Origin');
  }
  res.set('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
  next();
});
clinicHttp.use(json({ limit:'256kb' }));

export function clinicPost<T extends { clinicId:string }>(
  path: string, schema: z.ZodType<T>, roles: string[], handler: (data:T, res:Response) => Promise<void>,
) {
  clinicHttp.post(path, async (req:Request, res:Response) => {
    const token = req.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
    if (!token) { res.status(401).json({ error:'Entre novamente no VittaDesk.' }); return; }
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error:parsed.error.issues[0]?.message || 'Confira os dados enviados.' }); return;
    }
    try {
      const auth = await db.auth.getUser(token);
      if (auth.error || !auth.data.user) throw new ClinicError('Sua sessão expirou. Entre novamente.',401);
      const member = result(await db.from('clinic_members').select('role').eq('clinic_id',parsed.data.clinicId)
        .eq('user_id',auth.data.user.id).maybeSingle());
      if (!member || !roles.includes(member.role)) throw new ClinicError('Sem permissão nesta clínica.',403);
      await handler(parsed.data,res);
    } catch (error) {
      if (error instanceof ClinicError) { res.status(error.status).json({ error:error.message }); return; }
      safeLog('Operação clínica',error);
      res.status(500).json({ error:'Não foi possível concluir a operação.' });
    }
  });
}
