    private PluginCall authPending;
    private androidx.activity.result.ActivityResultLauncher<androidx.activity.result.IntentSenderRequest> googleLauncher;
    @Override public void load() {
        super.load();
        googleLauncher=getActivity().getActivityResultRegistry().register("omb.Google",
          new androidx.activity.result.contract.ActivityResultContracts.StartIntentSenderForResult(), result -> {
            PluginCall call=authPending;
            if(call==null)return;
            try {
                if(result.getResultCode()!=Activity.RESULT_OK || result.getData()==null)throw new IllegalStateException();
                finishGoogle(call,com.google.android.gms.auth.api.identity.Identity.getAuthorizationClient(getActivity())
                        .getAuthorizationResultFromIntent(result.getData()).getAccessToken());
            } catch(Exception e){failGoogle(call);}
          });
    }
    private void failGoogle(PluginCall call){
        if(authPending!=call)return;
        authPending=null; call.reject("Reconnect Google. Check the Android OAuth registration and signing certificate.");
    }
    private void finishGoogle(PluginCall call,String token){
        if(authPending!=call)return;
        if(token==null||token.isEmpty()){failGoogle(call);return;}
        authPending=null;
        JSObject response=new JSObject();response.put("token",token);call.resolve(response);
    }
    @PluginMethod public void authorizeGoogle(PluginCall call){
        getActivity().runOnUiThread(()->{
            if(authPending!=null){call.reject("Google sign-in in progress");return;}
            authPending=call;
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(()->failGoogle(call),180000);
            try {
                java.util.List<com.google.android.gms.common.api.Scope> scopes=new java.util.ArrayList<>();
                for(String scope : "openid email profile https://www.googleapis.com/auth/drive.file".split(" "))
                    scopes.add(new com.google.android.gms.common.api.Scope(scope));
                if(call.getBoolean("wide",false))scopes.add(new com.google.android.gms.common.api.Scope("https://www.googleapis.com/auth/spreadsheets"));
                com.google.android.gms.auth.api.identity.AuthorizationRequest req=
                    com.google.android.gms.auth.api.identity.AuthorizationRequest.builder().setRequestedScopes(scopes).build();
                com.google.android.gms.auth.api.identity.Identity.getAuthorizationClient(getActivity()).authorize(req)
                  .addOnSuccessListener(result->{
                    if(authPending!=call)return;
                    if(!result.hasResolution()){finishGoogle(call,result.getAccessToken());return;}
                    if(!call.getBoolean("interactive",false)||result.getPendingIntent()==null){failGoogle(call);return;}
                    try {googleLauncher.launch(new androidx.activity.result.IntentSenderRequest.Builder(result.getPendingIntent()).build());}
                    catch(Exception e){failGoogle(call);}
                  }).addOnFailureListener(err->failGoogle(call));
            }catch(Exception e){failGoogle(call);}
        });
    }
