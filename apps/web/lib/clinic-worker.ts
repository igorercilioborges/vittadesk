import { supabase } from './supabase';

export async function clinicRequest<T>(path:string, body:object):Promise<T> {
  const origin = process.env.NEXT_PUBLIC_WORKER_URL;
  const token = (await supabase?.auth.getSession())?.data.session?.access_token;
  if (!origin || !token) throw new Error('Entre no VittaDesk e verifique a conexão com o serviço da clínica.');
  const response = await fetch(new URL('/clinic'+path,origin),{
    method:'POST', cache:'no-store', signal:AbortSignal.timeout(90_000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    body:JSON.stringify(body),
  });
  const data = await response.json().catch(()=>null);
  if (!response.ok || data===null) throw new Error(data?.error || 'O serviço da clínica não respondeu. Tente novamente.');
  return data as T;
}
